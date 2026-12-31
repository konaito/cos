// CPU の順番がなかなか回らないサーバーで、開いたことのある会話へ戻ったときに「続きの確認」が消えるまでの秒数を測る。
//
//   bun scripts/measure-stall.ts <測る checkout> [CPU の割合%=2] [切り替える回数=8] [会話ごとの worktree add の数=0]
//
// サーバーは作り物の控えを持つ一時ディレクトリに向けて別のポートで立てる。SIGSTOP と SIGCONT で割り当てを絞る。
// 画面の側は、このリポジトリの ConversationStore と Latest をそのまま使い、同じ宛先への接続を6本に絞る。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { api } from "../src/web/lib/api.ts";
import { Latest } from "../src/web/lib/latest.ts";
import { ConversationStore } from "../src/web/model/store.ts";

const [checkout, share = "2", times = "8", adds = "0"] = process.argv.slice(2);
if (!checkout) throw new Error("測る checkout を渡す");

const CONVERSATIONS = 67;
const EVENTS = 930;
const PORT = 4700 + Math.floor(Math.random() * 90);
const CONNECTIONS = 6;
const PERIOD_MS = 200;
const BETWEEN_MS = 6000;

const home = mkdtempSync(join(tmpdir(), "cos-stall-"));
const ids = Array.from({ length: CONVERSATIONS }, (_, n) => `c-stall-${String(n).padStart(3, "0")}`);

function seed(): void {
  mkdirSync(join(home, "conversations"), { recursive: true });
  const long = "控えの中の長い出力。".repeat(120);
  for (const [n, id] of ids.entries()) {
    const at = new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
    const lines: string[] = [];
    const add = (body: Record<string, unknown>) => lines.push(JSON.stringify({ ...body, seq: lines.length + 1, at }));
    add({ kind: "user", text: "頼む" });
    add({ kind: "run_started", profile: "fake", agents: [] });
    // bot が作って、もう消した worktree。対応待ちの計算は、この場所を会話のコマンドから解く。
    for (let k = 0; k < Number(adds); k++) {
      const path = join(home, "projects", "demo.wt", `w${n}-${k}`);
      add({ kind: "tool_call", id: `w${n}-${k}`, name: "Bash", input: { command: `git -C ${join(home, "projects", "demo")} worktree add -b b${n}-${k} ${path} origin/main` } });
      add({ kind: "tool_result", id: `w${n}-${k}`, output: "ok", isError: false });
    }
    for (let step = 0; lines.length < EVENTS; step++) {
      const jobId = `j${n}-${Math.floor(step / 40)}`;
      if (step % 40 === 0) add({ kind: "job_started", jobId, botId: "implementer", description: "直す", prompt: "直して", detached: true });
      add({ kind: "tool_call", id: `t${n}-${step}`, name: "Bash", input: { command: `git -C /tmp/demo log --oneline -5 # ${step}` }, jobId });
      add({ kind: "tool_result", id: `t${n}-${step}`, output: long, isError: false, jobId });
      if (step % 40 === 39) add({ kind: "job_finished", jobId, botId: "implementer", status: "done", reply: "終わった" });
    }
    add({ kind: "run_finished", status: "done", durationMs: 1 });
    writeFileSync(join(home, "conversations", `${id}.jsonl`), `${lines.join("\n")}\n`);
    writeFileSync(join(home, "conversations", `${id}.json`), JSON.stringify({ id, title: `会話${n}`, createdAt: at, updatedAt: at, lastStatus: "done", kept: { runs: [] } }));
  }
}

const real = globalThis.fetch;
const waiting: (() => void)[] = [];
let used = 0;

// ブラウザが同じ宛先へ同時に張れる接続の数。空くまで、頼んだ順に待つ。
async function connection(signal?: AbortSignal | null): Promise<() => void> {
  if (used >= CONNECTIONS) {
    await new Promise<void>((done, fail) => {
      const turn = () => done();
      waiting.push(turn);
      signal?.addEventListener("abort", () => {
        const index = waiting.indexOf(turn);
        if (index >= 0) waiting.splice(index, 1);
        fail(signal.reason);
      });
    });
  } else used++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = waiting.shift();
    if (next) next();
    else used--;
  };
}

const url = (path: string) => `http://127.0.0.1:${PORT}${path}`;

globalThis.fetch = (async (path: string, init?: RequestInit) => {
  const release = await connection(init?.signal);
  try {
    const response = await real(url(path), init);
    const body = await response.arrayBuffer();
    return new Response(body, { status: response.status, headers: response.headers });
  } finally {
    release();
  }
}) as typeof fetch;

class Source {
  static readonly CLOSED = 2;
  readyState = 0;
  onopen?: () => void;
  onerror?: () => void;
  onmessage?: (message: { data: string; lastEventId: string }) => void;
  private readonly listeners = new Map<string, () => void>();
  private readonly abort = new AbortController();

  constructor(path: string) {
    void this.run(path).catch(() => {
      if (this.abort.signal.aborted) return;
      this.readyState = Source.CLOSED;
      this.onerror?.();
    });
  }

  addEventListener(kind: string, listener: () => void): void {
    this.listeners.set(kind, listener);
  }

  close(): void {
    this.readyState = Source.CLOSED;
    this.abort.abort();
  }

  private async run(path: string): Promise<void> {
    const release = await connection(this.abort.signal);
    try {
      const response = await real(url(path), { signal: this.abort.signal });
      this.readyState = 1;
      this.onopen?.();
      const decoder = new TextDecoder();
      let rest = "";
      for await (const chunk of response.body!) {
        const blocks = (rest + decoder.decode(chunk, { stream: true })).split("\n\n");
        rest = blocks.pop()!;
        for (const block of blocks) this.handle(block);
      }
      throw new Error("閉じられた");
    } finally {
      release();
    }
  }

  private handle(block: string): void {
    const field = (name: string) => block.split("\n").find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
    const kind = field("event");
    const data = field("data");
    if (kind) this.listeners.get(kind)?.();
    else if (data) this.onmessage?.({ data, lastEventId: field("id") ?? "" });
  }
}
Object.assign(globalThis, { EventSource: Source });

const until = async (done: () => boolean, limitMs: number) => {
  const started = performance.now();
  while (!done()) {
    if (performance.now() - started > limitMs) throw new Error(`${limitMs / 1000}秒待っても終わらない`);
    await Bun.sleep(20);
  }
  return (performance.now() - started) / 1000;
};

const cpuSeconds = (pid: number) => {
  const [minutes = "0", seconds = "0"] = Bun.spawnSync(["ps", "-o", "time=", "-p", String(pid)]).stdout.toString().trim().split(":");
  return Number(minutes) * 60 + Number(seconds);
};

seed();
const server = Bun.spawn(["bun", "run", "src/server/index.ts"], {
  cwd: resolve(checkout),
  env: {
    PATH: process.env.PATH!,
    HOME: home,
    COS_HOME: home,
    COS_SPACE: join(home, "space"),
    COS_PORT: String(PORT),
    CLAUDE_CONFIG_DIR: join(home, "claude"),
  },
  stdout: "ignore",
  stderr: "inherit",
});
let throttling = true;
const stop: (() => void)[] = [];
try {
  await until(() => Bun.spawnSync(["curl", "-sf", "-m", "2", url("/api/state")]).exitCode === 0, 120_000);
  await real(url("/api/attention"));

  const runMs = (PERIOD_MS * Number(share)) / 100;
  const throttle = (async () => {
    while (throttling) {
      server.kill("SIGSTOP");
      await Bun.sleep(PERIOD_MS - runMs);
      server.kill("SIGCONT");
      await Bun.sleep(runMs);
    }
  })();

  // App.tsx と PermitNotice.tsx の読み直し。
  const polls: [(signal: AbortSignal) => Promise<unknown>, number][] = [
    [api.permits, 3000],
    [api.conversations, 4000],
    [api.attention, 5000],
    [api.state, 15_000],
    [api.bots, 20_000],
  ];
  for (const [load, every] of polls) {
    const latest = new Latest<unknown>(
      () => {},
      () => {},
    );
    latest.start(load);
    const timer = setInterval(() => latest.poll(load), every);
    stop.push(() => {
      clearInterval(timer);
      latest.stop();
    });
  }

  const startedAt = performance.now();
  const cpuBefore = cpuSeconds(server.pid);
  const stores = [new ConversationStore(ids[0]!), new ConversationStore(ids[1]!)];
  for (const store of stores) {
    store.start();
    await until(() => !store.getSnapshot().waiting, 600_000);
    store.stop();
  }

  const seconds: number[] = [];
  for (let n = 0; n < Number(times); n++) {
    await Bun.sleep(BETWEEN_MS);
    const store = stores[n % 2]!;
    store.start();
    seconds.push(await until(() => !store.getSnapshot().waiting, 600_000));
    await Bun.sleep(100);
    store.stop();
    console.log(`切り替え${n + 1}: ${seconds.at(-1)!.toFixed(1)}秒`);
  }

  const elapsed = (performance.now() - startedAt) / 1000;
  const sorted = [...seconds].sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      share: Number(share),
      adds: Number(adds),
      times: seconds.length,
      median: Number(sorted[Math.floor(sorted.length / 2)]!.toFixed(1)),
      max: Number(sorted.at(-1)!.toFixed(1)),
      shown: seconds.filter((s) => s >= 2).length,
      late: seconds.filter((s) => s >= 10).length,
      cpuPercent: Number((((cpuSeconds(server.pid) - cpuBefore) / elapsed) * 100).toFixed(1)),
    }),
  );
  throttling = false;
  await throttle;
} finally {
  throttling = false;
  for (const end of stop) end();
  server.kill("SIGCONT");
  server.kill("SIGKILL");
  await server.exited;
  rmSync(home, { recursive: true, force: true });
}
process.exit(0);
