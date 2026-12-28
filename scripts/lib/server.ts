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
  bots: () => Promise<BotSummary[]>;
};

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = probe.port;
  await probe.stop(true);
  if (port === undefined) throw new Error("空きポートを取れなかった");
  return port;
}

// 本番の定義の写しと空の記録の置き場でサーバーを立てる。本番の ~/.cos と .claude/agents/ には触らない。
export async function withTestServer<T>(
  label: string,
  run: (server: TestServer) => Promise<T>,
  env: Record<string, string> = {},
  settings: Record<string, unknown> = {},
): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), `cos-${label}-`));
  const defs = join(root, "defs");
  const agentsDir = join(defs, ".claude", "agents");
  const home = join(root, "home");
  mkdirSync(agentsDir, { recursive: true });
  copyDefaults(join(serverRoot, ".claude", "agents"), agentsDir);
  mkdirSync(home, { recursive: true });
  const settingsFile = join(home, "config.json");
  writeFileSync(settingsFile, JSON.stringify(settings));

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const spawn = () => Bun.spawn(["bun", "run", "src/server/index.ts"], {
    cwd: serverRoot,
    env: {
      ...process.env,
      COS_HOME: home,
      COS_CONFIG: settingsFile,
      CAM_HOME: process.env.CAM_HOME ?? readSettings().cam ?? "",
      COS_AGENTS_ROOT: defs,
      COS_PORT: String(port),
      COS_MODEL: process.env.COS_MODEL ?? "haiku",
      COS_TIMEOUT_MIN: process.env.COS_TIMEOUT_MIN ?? "5",
      ...env,
    },
    stdout: "ignore",
    stderr: "inherit",
  });
  let child = spawn();

  const headers = { "content-type": "application/json", origin: base };
  const api = async <R>(path: string, init?: RequestInit): Promise<R> => {
    const response = await fetch(`${base}${path}`, init);
    if (!response.ok) throw new Error(`${path} が ${response.status} を返した: ${await response.text()}`);
    return (await response.json()) as R;
  };

  const untilReady = async () => {
    let ready = false;
    for (let i = 0; i < 50 && !ready; i++) {
      ready = await api("/api/state").then(
        () => true,
        () => false,
      );
      if (!ready) await Bun.sleep(200);
    }
    if (!ready) throw new Error("サーバーが立たなかった");
  };

  try {
    await untilReady();

    const log = (conversationId: string, after = 0) => api<LogEvent[]>(`/api/conversations/${conversationId}/log?after=${after}`);
    const post = async (conversationId: string, text: string) => {
      const response = await fetch(`${base}/api/conversations/${conversationId}/messages`, { method: "POST", headers, body: JSON.stringify({ text }) });
      return response.status;
    };

    const get = (conversationId: string) => api<ConversationSummary>(`/api/conversations/${conversationId}`);
    const settled = async (conversationId: string) => {
      for (let i = 0; i < 2400; i++) {
        if (!(await get(conversationId)).running) return;
        await Bun.sleep(500);
      }
      throw new Error("20分たっても、返事か bot が動いている");
    };
    const stopAt = async (path: string, body: object) => (await api<{ stopped: boolean }>(path, { method: "POST", headers, body: JSON.stringify(body) })).stopped;

    return await run({
      base,
      get pid() {
        return child.pid;
      },
      agentsDir,
      home,
      alive: () => child.exitCode === null,
      restart: async (between) => {
        child.kill();
        await child.exited;
        between?.();
        child = spawn();
        await untilReady();
      },
      sessions: (conversationId) => api<ConversationSessions>(`/api/conversations/${conversationId}/sessions`),
      newConversation: () => api<ConversationSummary>("/api/conversations", { method: "POST", headers, body: "{}" }),
      bots: () => api<BotSummary[]>("/api/bots"),
      post,
      log,
      get,
      settled,
      stop: (conversationId, scope = "all") => stopAt(`/api/conversations/${conversationId}/stop`, { scope }),
      stopBot: (conversationId, jobId) => stopAt(`/api/conversations/${conversationId}/jobs/${jobId}/stop`, {}),
      send: async (conversationId, text) => {
        const before = (await log(conversationId)).length;
        const status = await post(conversationId, text);
        if (status !== 202) throw new Error(`送信が ${status} で断られた`);
        await settled(conversationId);
        return log(conversationId, before);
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
export const finishOf = (events: LogEvent[]) => events.findLast((event) => event.kind === "run_finished");
export const loadedOf = (events: LogEvent[]) => events.flatMap((event) => (event.kind === "run_started" ? event.agents : []));
