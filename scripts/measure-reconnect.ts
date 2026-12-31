// 会話の接続を切ってから、画面が欠けの無い中身に戻るまでの秒数を測る。
//
//   bun scripts/measure-reconnect.ts <測る checkout> [試行回数=10] [上限の秒数=30]
//
// 測る checkout の EventLog と sse() を手元で立て、同じ checkout の ConversationStore でつなぐ。間の TCP 中継で接続を切る。
// 切り方は2つ。silent は、閉じずに何も流さない。close は、両側を閉じる。切った後につなぐ接続は、そのまま通す。
import type { Socket, TCPSocketListener } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [checkout, trials = "10", limit = "30"] = process.argv.slice(2);
if (!checkout) throw new Error("測る checkout を渡す");
const from = (path: string) => import(join(resolve(checkout), path));
const { EventLog } = (await from("src/server/events.ts")) as typeof import("../src/server/events.ts");
const { sse } = (await from("src/server/sse.ts")) as typeof import("../src/server/sse.ts");
const { ConversationStore } = (await from("src/web/model/store.ts")) as typeof import("../src/web/model/store.ts");

const BROWSER_RETRY_MS = 3000;
const DELTA_MS = 200;
const PIECE = "あいうえお";

type Pair = { down: Socket<Pair>; up?: Socket<Pair>; pending: Buffer[]; dead: boolean };

async function relay(target: number) {
  const pairs = new Set<Pair>();
  const server: TCPSocketListener<Pair> = Bun.listen<Pair>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      async open(down) {
        const pair: Pair = { down, pending: [], dead: false };
        down.data = pair;
        pairs.add(pair);
        pair.up = await Bun.connect<Pair>({
          hostname: "127.0.0.1",
          port: target,
          data: pair,
          socket: {
            data: (_up, chunk) => void (pair.dead || pair.down.write(chunk)),
            close: () => void (pair.dead || pair.down.end()),
          },
        });
        for (const chunk of pair.pending.splice(0)) pair.up.write(chunk);
      },
      data(down, chunk) {
        const pair = down.data;
        if (pair.dead) return;
        if (pair.up) pair.up.write(chunk);
        else pair.pending.push(Buffer.from(chunk));
      },
      close(down) {
        if (!down.data.dead) down.data.up?.end();
      },
    },
  });
  return {
    port: server.port,
    silence: () => pairs.forEach((pair) => (pair.dead = true)),
    close: () =>
      pairs.forEach((pair) => {
        pair.down.end();
        pair.up?.end();
      }),
    stop: () => {
      pairs.forEach((pair) => {
        pair.down.end();
        pair.up?.end();
      });
      server.stop(true);
    },
  };
}

// ブラウザの EventSource の代わり。閉じられたら、約3秒後に Last-Event-ID を付けてつなぎ直す。
class Source {
  static readonly CLOSED = 2;
  static origin = new Map<string, string>();
  readyState = 0;
  onopen?: () => void;
  onerror?: () => void;
  onmessage?: (message: { data: string; lastEventId: string }) => void;
  private readonly listeners = new Map<string, (message: { data: string }) => void>();
  private readonly abort = new AbortController();
  private lastId = "";

  constructor(private readonly path: string) {
    void this.run();
  }

  addEventListener(kind: string, listener: (message: { data: string }) => void): void {
    this.listeners.set(kind, listener);
  }

  close(): void {
    this.readyState = Source.CLOSED;
    this.abort.abort();
  }

  private async run(): Promise<void> {
    const id = this.path.split("/")[3]!;
    while (!this.abort.signal.aborted) {
      try {
        const headers: Record<string, string> = this.lastId ? { "last-event-id": this.lastId } : {};
        const response = await fetch(Source.origin.get(id) + this.path, { signal: this.abort.signal, headers, keepalive: false });
        this.readyState = 1;
        this.onopen?.();
        const decoder = new TextDecoder();
        let rest = "";
        for await (const chunk of response.body!) {
          const blocks = (rest + decoder.decode(chunk, { stream: true })).split("\n\n");
          rest = blocks.pop()!;
          for (const block of blocks) this.handle(block);
        }
      } catch {
        if (this.abort.signal.aborted) return;
      }
      this.readyState = 0;
      this.onerror?.();
      await Bun.sleep(BROWSER_RETRY_MS);
    }
  }

  private handle(block: string): void {
    const field = (name: string) => block.split("\n").find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
    const kind = field("event");
    const data = field("data");
    const id = field("id");
    if (id) this.lastId = id;
    if (kind) this.listeners.get(kind)?.({ data: data ?? "" });
    else if (data) this.onmessage?.({ data, lastEventId: id ?? "" });
  }
}
Object.assign(globalThis, { EventSource: Source });

const real = globalThis.fetch;
globalThis.fetch = ((path: string, init?: RequestInit) =>
  path.startsWith("/") ? Promise.resolve(Response.json({ replying: true, running: true, lastStatus: "done" })) : real(path, init)) as typeof fetch;

const dir = mkdtempSync(join(tmpdir(), "cos-reconnect-"));
const logs = new Map<string, InstanceType<typeof EventLog>>();
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  fetch(request) {
    const url = new URL(request.url);
    const cursor = request.headers.get("last-event-id") ?? url.searchParams.get("after") ?? "0";
    return sse(logs.get(url.pathname.split("/")[3]!)!, cursor, request.signal, true, true);
  },
});

type Scene = "idle-silent" | "reply-silent" | "reply-close";

async function trial(scene: Scene, n: number): Promise<number | undefined> {
  const id = `${scene}-${n}`;
  const log = new EventLog(join(dir, `${id}.jsonl`));
  logs.set(id, log);
  const proxy = await relay(server.port!);
  Source.origin.set(id, `http://127.0.0.1:${proxy.port}`);
  log.append({ kind: "user", text: "頼む" });
  log.append({ kind: "run_started", profile: "p", agents: [] });
  if (scene === "idle-silent") log.append({ kind: "run_finished", status: "done", durationMs: 1 });

  let written = "";
  const writer =
    scene === "idle-silent"
      ? undefined
      : setInterval(() => {
          written += PIECE;
          log.emitTransient({ kind: "text_delta", delta: PIECE });
        }, DELTA_MS);
  const store = new ConversationStore(id);
  const shown = () => {
    const item = store.getSnapshot().timeline.items.at(-1);
    return item?.kind === "run" ? item : undefined;
  };
  store.start();
  try {
    // 切る時刻を試行ごとにずらし、生存の知らせとの位相をならす。
    await Bun.sleep(3000 + (n * 700) % 3000);
    if (scene === "reply-close") proxy.close();
    else proxy.silence();
    const cut = performance.now();
    if (scene === "idle-silent") {
      await Bun.sleep(1000);
      log.append({ kind: "user", text: "切れた後の文" });
    }
    const back = () => {
      if (scene === "idle-silent") return store.getSnapshot().timeline.items.some((item) => item.kind === "user" && item.text === "切れた後の文");
      const draft = shown()?.draft ?? "";
      return performance.now() - cut > 100 && draft.length >= written.length - PIECE.length * 2 && written.startsWith(draft) && draft !== "" && arrived(draft);
    };
    let previous = "";
    let grewAt = 0;
    // 黙った接続の手元の本文は、切れた時の長さで止まる。続きが足されたことまで見る。
    const atCut = written.length;
    const arrived = (draft: string) => {
      if (draft !== previous) {
        previous = draft;
        grewAt = performance.now();
      }
      return draft.length > atCut && grewAt > cut;
    };
    while (performance.now() - cut < Number(limit) * 1000) {
      if (back()) return (performance.now() - cut) / 1000;
      await Bun.sleep(20);
    }
    return undefined;
  } finally {
    clearInterval(writer);
    store.stop();
    proxy.stop();
  }
}

for (const scene of ["idle-silent", "reply-silent", "reply-close"] as const) {
  const seconds = await Promise.all(Array.from({ length: Number(trials) }, (_, n) => trial(scene, n)));
  const sorted = seconds.map((s) => s ?? Infinity).sort((a, b) => a - b);
  const shownAs = (s: number) => (s === Infinity ? "回復せず" : Number(s.toFixed(1)));
  console.log(
    JSON.stringify({
      scene,
      times: sorted.length,
      median: shownAs(sorted[Math.floor(sorted.length / 2)]!),
      max: shownAs(sorted.at(-1)!),
      late: sorted.filter((s) => s >= 10).length,
      lost: sorted.filter((s) => s === Infinity).length,
    }),
  );
}
server.stop(true);
rmSync(dir, { recursive: true, force: true });
process.exit(0);
