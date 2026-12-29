import { join } from "node:path";

export type SlowRoute = {
  url: string;
  received: (match: RegExp) => number;
  requests: (match: RegExp) => string[];
  reset: () => void;
  // 当たる要求に、次の count 回だけ返事をしない。
  stall: (match: RegExp, count: number) => void;
  // 当たる要求の返事を遅らせる。
  hold: (match: RegExp, ms: number) => void;
  // 当たる要求の返事を、最初の bytes を送った所で1回だけ止める。
  pause: (match: RegExp, bytes: number, ms: number) => void;
  fail: (match: RegExp | undefined) => void;
  stop: () => Promise<void>;
};

type Options = { target: string; web?: string; kbps: number; delayMs: number };

const CHUNK = 4096;

// 公開の経路の代わり。どの接続も1本の回線を分け合い、API の帯域と遅延を絞る。画面のファイルは絞らない。web を渡すと、画面だけは別のビルドを配る。
export function startSlowRoute({ target, web, kbps, delayMs }: Options): SlowRoute {
  const bytesPerMs = (kbps * 1000) / 8 / 1000;
  let freeAt = 0;
  let seen: { path: string; bytes: number }[] = [];
  let stalls: { match: RegExp; left: number }[] = [];
  let holds: { match: RegExp; ms: number }[] = [];
  let pausing: { match: RegExp; bytes: number; ms: number } | undefined;
  let failing: RegExp | undefined;

  const cross = async (bytes: number) => {
    freeAt = Math.max(performance.now(), freeAt) + bytes / bytesPerMs;
    await Bun.sleep(Math.max(0, freeAt - performance.now()));
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname + url.search;
      if (web && !url.pathname.startsWith("/api/")) {
        const file = Bun.file(join(web, url.pathname));
        return new Response(url.pathname !== "/" && (await file.exists()) ? file : Bun.file(join(web, "index.html")));
      }
      const entry = { path, bytes: 0 };
      seen.push(entry);
      const stall = stalls.find(({ match, left }) => left > 0 && match.test(path));
      if (stall) {
        stall.left--;
        await new Promise((resolve) => request.signal.addEventListener("abort", resolve));
        return new Response(null, { status: 499 });
      }
      if (failing?.test(path)) return Response.json({ error: "絞った口が落とした" }, { status: 502 });
      await Bun.sleep(delayMs + (holds.find(({ match }) => match.test(path))?.ms ?? 0));
      const headers = new Headers(request.headers);
      for (const name of ["host", "origin", "accept-encoding"]) headers.delete(name);
      // サーバーは、書き込みの Origin が自分でないと断る。
      if (request.headers.has("origin")) headers.set("origin", new URL(target).origin);
      const upstream = await fetch(target + path, {
        method: request.method,
        headers,
        body: request.method === "GET" ? undefined : await request.arrayBuffer(),
        signal: request.signal,
      });
      const reader = upstream.body?.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const next = await reader?.read().catch(() => undefined);
          if (!next || next.done) return controller.close();
          for (let at = 0; at < next.value.length; at += CHUNK) {
            const part = next.value.subarray(at, at + CHUNK);
            if (url.pathname.startsWith("/api/")) await cross(part.length);
            if (request.signal.aborted) return;
            entry.bytes += part.length;
            controller.enqueue(part);
            if (pausing?.match.test(path) && entry.bytes >= pausing.bytes) {
              const { ms } = pausing;
              pausing = undefined;
              await Bun.sleep(ms);
            }
          }
        },
        cancel: () => void reader?.cancel().catch(() => undefined),
      });
      const type = upstream.headers.get("content-type");
      return new Response(body, { status: upstream.status, headers: { "cache-control": "no-store", ...(type ? { "content-type": type } : {}) } });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    received: (match) => seen.reduce((total, { path, bytes }) => total + (match.test(path) ? bytes : 0), 0),
    requests: (match) => seen.flatMap(({ path }) => (match.test(path) ? [path] : [])),
    reset: () => {
      seen = [];
      stalls = [];
      holds = [];
      pausing = undefined;
      failing = undefined;
    },
    stall: (match, count) => void stalls.push({ match, left: count }),
    hold: (match, ms) => void holds.push({ match, ms }),
    pause: (match, bytes, ms) => void (pausing = { match, bytes, ms }),
    fail: (match) => void (failing = match),
    stop: () => server.stop(true),
  };
}

type Command = { stall?: [string, number]; hold?: [string, number]; pause?: [string, number, number]; fail?: string | null; reset?: true; received?: string };

// 台本はブラウザの操作を同期で待つので、同じプロセスに置くと口も止まる。別のプロセスで立て、HTTP で操る。
export async function spawnSlowRoute(options: Options) {
  const child = Bun.spawn(["bun", import.meta.path, JSON.stringify(options)], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const { value } = await child.stdout.getReader().read();
  const { url, control } = JSON.parse(new TextDecoder().decode(value)) as { url: string; control: string };
  const tell = async (command: Command) => ((await (await fetch(control, { method: "POST", body: JSON.stringify(command) })).json()) as { received: number }).received;
  return {
    url,
    received: (match: RegExp) => tell({ received: match.source }),
    reset: () => tell({ reset: true }),
    stall: (match: RegExp, count: number) => tell({ stall: [match.source, count] }),
    hold: (match: RegExp, ms: number) => tell({ hold: [match.source, ms] }),
    pause: (match: RegExp, bytes: number, ms: number) => tell({ pause: [match.source, bytes, ms] }),
    fail: (match: RegExp | undefined) => tell({ fail: match?.source ?? null }),
    stop: () => child.kill(),
  };
}

if (import.meta.main) {
  const route = startSlowRoute(JSON.parse(process.argv[2]!) as Options);
  const control = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { stall, hold, pause, fail, reset, received } = (await request.json()) as Command;
      if (reset) route.reset();
      if (stall) route.stall(new RegExp(stall[0]), stall[1]);
      if (hold) route.hold(new RegExp(hold[0]), hold[1]);
      if (pause) route.pause(new RegExp(pause[0]), pause[1], pause[2]);
      if (fail !== undefined) route.fail(fail === null ? undefined : new RegExp(fail));
      return Response.json({ received: received === undefined ? 0 : route.received(new RegExp(received)) });
    },
  });
  console.log(JSON.stringify({ url: route.url, control: `http://127.0.0.1:${control.port}` }));
}
