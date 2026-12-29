import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyDefaults } from "../../src/server/agents.ts";
import { readSettings } from "../../src/server/settings.ts";
import type { BotSummary, ConversationSessions, ConversationSummary, LogEvent, StopScope } from "../../src/shared/protocol.ts";

export const repoRoot = join(import.meta.dir, "..", "..");

// 変更の前と後を同じ台本で比べるとき、別の checkout のサーバーを立てる。
const serverRoot = process.env.COS_SERVER_ROOT ?? repoRoot;

export type TestServer = {
  base: string;
  readonly pid: number;
  agentsDir: string;
  home: string;
  // 試験用の bot の定義を置く。同じ名前の定義は上書きする。
  define: (name: string, text: string) => void;
  alive: () => boolean;
  // サーバーを止め、間に頼まれたことをしてから、同じ置き場とポートで立て直す。
  restart: (between?: () => void) => Promise<void>;
  sessions: (conversationId: string) => Promise<ConversationSessions>;
  newConversation: () => Promise<ConversationSummary>;
  post: (conversationId: string, text: string) => Promise<number>;
  log: (conversationId: string, after?: number) => Promise<LogEvent[]>;
  stop: (conversationId: string, scope?: StopScope) => Promise<boolean>;
  stopBot: (conversationId: string, jobId: string) => Promise<boolean>;
  get: (conversationId: string) => Promise<ConversationSummary>;
  // CoS の返事も bot も終わるまで待つ。
  settled: (conversationId: string) => Promise<void>;
  send: (conversationId: string, text: string) => Promise<LogEvent[]>;
  // 新しい会話を作って1通送る。
  ask: (text: string) => Promise<LogEvent[]>;
  bots: () => Promise<BotSummary[]>;
};

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = probe.port;
  await probe.stop(true);
  if (port === undefined) throw new Error("空きポートを取れなかった");
  return port;
}

type Options = { label: string; env?: Record<string, string>; settings?: Record<string, unknown> };

type Place = { agentsRoot: string; agentsDir: string; home: string; settingsFile: string };

function makePlace(label: string, settings: Record<string, unknown>): Place {
  const root = mkdtempSync(join(tmpdir(), `cos-${label}-`));
  const agentsRoot = join(root, "defs");
  const agentsDir = join(agentsRoot, ".claude", "agents");
  const home = join(root, "home");
  mkdirSync(agentsDir, { recursive: true });
  copyDefaults(join(serverRoot, ".claude", "agents"), agentsDir);
  mkdirSync(home, { recursive: true });
  const settingsFile = join(home, "config.json");
  writeFileSync(settingsFile, JSON.stringify(settings));
  return { agentsRoot, agentsDir, home, settingsFile };
}

function spawnServer({ agentsRoot, home, settingsFile }: Place, port: number, env: Record<string, string>) {
  return Bun.spawn(["bun", "run", "src/server/index.ts"], {
    cwd: serverRoot,
    env: {
      ...process.env,
      COS_HOME: home,
      COS_CONFIG: settingsFile,
      CAM_HOME: process.env.CAM_HOME ?? readSettings().cam ?? "",
      COS_AGENTS_ROOT: agentsRoot,
      COS_PORT: String(port),
      COS_MODEL: process.env.COS_MODEL ?? "haiku",
      COS_TIMEOUT_MIN: process.env.COS_TIMEOUT_MIN ?? "5",
      ...env,
    },
    stdout: "ignore",
    stderr: "inherit",
  });
}

type Client = Pick<TestServer, "sessions" | "newConversation" | "post" | "log" | "stop" | "stopBot" | "get" | "settled" | "send" | "ask" | "bots">;

function clientOf(base: string): Client {
  const headers = { "content-type": "application/json", origin: base };
  const api = async <R>(path: string, init?: RequestInit): Promise<R> => {
    const response = await fetch(`${base}${path}`, init);
    if (!response.ok) throw new Error(`${path} が ${response.status} を返した: ${await response.text()}`);
    return (await response.json()) as R;
  };
  const stopAt = async (path: string, body: object) => (await api<{ stopped: boolean }>(path, { method: "POST", headers, body: JSON.stringify(body) })).stopped;

  const client: Client = {
    sessions: (conversationId) => api(`/api/conversations/${conversationId}/sessions`),
    newConversation: () => api("/api/conversations", { method: "POST", headers, body: "{}" }),
    bots: () => api("/api/bots"),
    get: (conversationId) => api(`/api/conversations/${conversationId}`),
    log: (conversationId, after = 0) => api(`/api/conversations/${conversationId}/log?after=${after}`),
    post: async (conversationId, text) => {
      const response = await fetch(`${base}/api/conversations/${conversationId}/messages`, { method: "POST", headers, body: JSON.stringify({ text }) });
      return response.status;
    },
    settled: async (conversationId) => {
      for (let i = 0; i < 2400; i++) {
        if (!(await client.get(conversationId)).running) return;
        await Bun.sleep(500);
      }
      throw new Error("20分たっても、返事か bot が動いている");
    },
    stop: (conversationId, scope = "all") => stopAt(`/api/conversations/${conversationId}/stop`, { scope }),
    stopBot: (conversationId, jobId) => stopAt(`/api/conversations/${conversationId}/jobs/${jobId}/stop`, {}),
    send: async (conversationId, text) => {
      const before = (await client.log(conversationId)).length;
      const status = await client.post(conversationId, text);
      if (status !== 202) throw new Error(`送信が ${status} で断られた`);
      await client.settled(conversationId);
      return client.log(conversationId, before);
    },
    ask: async (text) => client.send((await client.newConversation()).id, text),
  };
  return client;
}

async function untilReady(base: string): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const ready = await fetch(`${base}/api/state`).then(
      (response) => response.ok,
      () => false,
    );
    if (ready) return;
    await Bun.sleep(200);
  }
  throw new Error("サーバーが立たなかった");
}

// 本番の定義の写しと空の記録の置き場でサーバーを立てる。本番の ~/.cos と .claude/agents/ には触らない。
export async function withTestServer<T>({ label, env = {}, settings = {} }: Options, run: (server: TestServer) => Promise<T>): Promise<T> {
  const place = makePlace(label, settings);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let child = spawnServer(place, port, env);
  try {
    await untilReady(base);
    return await run({
      ...clientOf(base),
      base,
      get pid() {
        return child.pid;
      },
      agentsDir: place.agentsDir,
      home: place.home,
      define: (name, text) => writeFileSync(join(place.agentsDir, `${name}.md`), text),
      alive: () => child.exitCode === null,
      restart: async (between) => {
        child.kill();
        await child.exited;
        between?.();
        child = spawnServer(place, port, env);
        await untilReady(base);
      },
    });
  } finally {
    child.kill();
    await child.exited;
  }
}

// サーバーの下で動いている claude。
export async function claudePids(serverPid: number): Promise<number[]> {
  const proc = Bun.spawn(["ps", "-axww", "-o", "pid=,ppid=,command="], { stdout: "pipe" });
  const rows = (await new Response(proc.stdout).text()).split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), command: match[3]! }] : [];
  });
  const under = new Set([serverPid]);
  for (let size = 0; size !== under.size; ) {
    size = under.size;
    for (const row of rows) if (under.has(row.parent)) under.add(row.pid);
  }
  return rows.filter(({ pid, command }) => pid !== serverPid && under.has(pid) && command.includes("--output-format stream-json")).map(({ pid }) => pid);
}

export const claudesUnder = async (serverPid: number) => (await claudePids(serverPid)).length;

// 試験用の置き場で動いた claude の数。サーバーから離れて残った物も数える。
export async function claudesOf(home: string): Promise<number> {
  const proc = Bun.spawn(["ps", "-axwwE", "-o", "command="], { stdout: "pipe" });
  return (await new Response(proc.stdout).text()).split("\n").filter((line) => line.includes(`COS_HOME=${home} `) && line.includes("--output-format stream-json")).length;
}

export const jobsOf = (events: LogEvent[]) => events.flatMap((event) => (event.kind === "job_started" ? [event.botId] : []));
export const replyStatuses = (events: LogEvent[]) => events.flatMap((event) => (event.kind === "run_finished" ? [event.status] : []));
export const endOf = (events: LogEvent[]) => replyStatuses(events).at(-1) ?? "なし";
export const openJobs = (events: LogEvent[]) => {
  const finished = new Set(events.flatMap((event) => (event.kind === "job_finished" ? [event.jobId] : [])));
  return events.flatMap((event) => (event.kind === "job_started" && !finished.has(event.jobId) ? [event] : []));
};
// jobId を渡さなければ CoS の文、渡せばその bot の文。
export const textsOf = (events: LogEvent[], jobId?: string) => events.flatMap((event) => (event.kind === "text" && event.jobId === jobId ? [event.text] : []));
export const commandOf = (event: Extract<LogEvent, { kind: "tool_call" }>) => (event.input as { command?: unknown }).command;
export const loadedOf = (events: LogEvent[]) => events.flatMap((event) => (event.kind === "run_started" ? event.agents : []));

// 1件ずつ結果を出し、全部通れば0、1件でも外れれば1を返す。
export function report(checks: [string, boolean][]): number {
  for (const [name, ok] of checks) console.log(`${ok ? "OK" : "NG"}: ${name}`);
  return checks.every(([, ok]) => ok) ? 0 : 1;
}
