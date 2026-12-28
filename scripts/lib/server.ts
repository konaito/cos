import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyDefaults } from "../../src/server/agents.ts";
import { readSettings } from "../../src/server/settings.ts";
import type { BotSummary, ConversationSummary, LogEvent } from "../../src/shared/protocol.ts";

export const repoRoot = join(import.meta.dir, "..", "..");

export type TestServer = {
  base: string;
  pid: number;
  agentsDir: string;
  home: string;
  alive: () => boolean;
  newConversation: () => Promise<ConversationSummary>;
  post: (conversationId: string, text: string) => Promise<number>;
  log: (conversationId: string, after?: number) => Promise<LogEvent[]>;
  stop: (conversationId: string) => Promise<boolean>;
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
  copyDefaults(join(repoRoot, ".claude", "agents"), agentsDir);
  mkdirSync(home, { recursive: true });
  const settingsFile = join(home, "config.json");
  writeFileSync(settingsFile, JSON.stringify(settings));

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = Bun.spawn(["bun", "run", "src/server/index.ts"], {
    cwd: repoRoot,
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

  const headers = { "content-type": "application/json", origin: base };
  const api = async <R>(path: string, init?: RequestInit): Promise<R> => {
    const response = await fetch(`${base}${path}`, init);
    if (!response.ok) throw new Error(`${path} が ${response.status} を返した: ${await response.text()}`);
    return (await response.json()) as R;
  };

  try {
    let ready = false;
    for (let i = 0; i < 50 && !ready; i++) {
      ready = await api("/api/state").then(
        () => true,
        () => false,
      );
      if (!ready) await Bun.sleep(200);
    }
    if (!ready) throw new Error("サーバーが立たなかった");

    const log = (conversationId: string, after = 0) => api<LogEvent[]>(`/api/conversations/${conversationId}/log?after=${after}`);
    const post = async (conversationId: string, text: string) => {
      const response = await fetch(`${base}/api/conversations/${conversationId}/messages`, { method: "POST", headers, body: JSON.stringify({ text }) });
      return response.status;
    };

    return await run({
      base,
      pid: child.pid,
      agentsDir,
      home,
      alive: () => child.exitCode === null,
      newConversation: () => api<ConversationSummary>("/api/conversations", { method: "POST", headers, body: "{}" }),
      bots: () => api<BotSummary[]>("/api/bots"),
      post,
      log,
      stop: async (conversationId) => (await api<{ stopped: boolean }>(`/api/conversations/${conversationId}/stop`, { method: "POST", headers, body: "{}" })).stopped,
      send: async (conversationId, text) => {
        const before = (await log(conversationId)).length;
        const status = await post(conversationId, text);
        if (status !== 202) throw new Error(`送信が ${status} で断られた`);
        for (let i = 0; i < 600; i++) {
          await Bun.sleep(1000);
          const events = await log(conversationId, before);
          if (events.some((event) => event.kind === "run_finished")) return events;
        }
        throw new Error("1通が10分で終わらなかった");
      },
    });
  } finally {
    child.kill();
    await child.exited;
  }
}

export const jobsOf = (events: LogEvent[]) => events.flatMap((event) => (event.kind === "job_started" ? [event.botId] : []));
export const finishOf = (events: LogEvent[]) => events.findLast((event) => event.kind === "run_finished");
export const loadedOf = (events: LogEvent[]) => events.flatMap((event) => (event.kind === "run_started" ? event.agents : []));
