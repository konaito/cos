import { homedir } from "node:os";
import { existsSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LogEvent, ServerState } from "../../../../../src/shared/protocol.ts";
import { CLAUDE_DIR, PROFILE, REPO, RUN_DIR, saveState, type State } from "./place.ts";
import { alive, die, environmentOf, listenersOn, sleep, stopProcess } from "./process.ts";

export function usesFakeClaude(state: State): boolean {
  const environment = environmentOf(state.pid);
  return (
    state.launcher.startsWith(`${state.runDir}/`) &&
    environment.includes(`CAM_HOME=${state.camHome}`) &&
    environment.includes(`COS_PROFILE=${PROFILE}`) &&
    existsSync(state.launcher) &&
    readFileSync(state.launcher, "utf8").includes("fake-claude.ts")
  );
}

export function guard(state: State): void {
  if (!alive(state.pid)) die(`サーバー（pid ${state.pid}）が動いていない。launch からやり直す`);
  if (!listenersOn(state.port).includes(state.pid)) die(`port ${state.port} を聞いているのが自分の pid ${state.pid} ではない。送信しない`);
  if (!usesFakeClaude(state)) die("サーバーの claude の起動コマンドが一時ディレクトリの偽物だと確かめられない。送信しない");
}

export async function api<T>(state: State, path: string): Promise<T> {
  const response = await fetch(`${state.url}${path}`);
  if (!response.ok) throw new Error(`${path} が ${response.status} を返した`);
  return (await response.json()) as T;
}

export function jobStatuses(log: LogEvent[]): Map<string, string> {
  const statuses = new Map<string, string>();
  for (const event of log) if (event.kind === "job_finished") statuses.set(event.jobId, event.status);
  return statuses;
}

export function readLog(state: State, id: string): LogEvent[] {
  return readFileSync(join(state.home, "conversations", `${id}.jsonl`), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as LogEvent);
}

const ENTRY = "src/server/index.ts";
type ServerPlace = Pick<State, "home" | "agentsRoot" | "camHome" | "port">;

function serverEnvironment(state: ServerPlace): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("COS_")) env[key] = value;
  }
  return {
    ...env,
    COS_HOME: state.home,
    COS_SPACE: join(state.home, "space"),
    COS_AGENTS_ROOT: state.agentsRoot,
    COS_PORT: String(state.port),
    COS_PROFILE: PROFILE,
    COS_BASH_GUARD: "",
    // 実物の codex は起こさない。手で確かめるときだけ、探す PATH を渡す。
    COS_CODEX_PATH: process.env.COS_VERIFY_CODEX_PATH ?? "",
    // 画面の操作は自動操作の Chrome なので、検証のサーバーにだけ通させる。
    COS_COMMAND_TEST_CLIENT: "/Applications/:" + join(homedir(), ".agent-browser") + "/",
    COS_MAX_BOTS: "16",
    CAM_HOME: state.camHome,
    CLAUDE_CONFIG_DIR: CLAUDE_DIR,
    FAKE_CLAUDE_LOG: join(RUN_DIR, "fake-claude.log"),
    FAKE_CLAUDE_SPEED: process.env.FAKE_CLAUDE_SPEED ?? "1",
    // gh は本物を呼ばず、GH_ANSWER の中身を返す偽物にする。
    PATH: `${join(RUN_DIR, "bin")}:${process.env.PATH}`,
  };
}

export function startServer(state: ServerPlace): number {
  const log = openSync(join(RUN_DIR, "server.log"), "a");
  const server = Bun.spawn(["bun", "run", ENTRY], { cwd: REPO, env: serverEnvironment(state), stdin: "ignore", stdout: log, stderr: log });
  server.unref();
  Bun.spawn(["caffeinate", "-i", "-w", String(server.pid)], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
  return server.pid;
}

export async function waitForServer(state: State): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const ready = await api<ServerState>(state, "/api/state").then(
      (serverState) => serverState.space.startsWith(RUN_DIR),
      () => false,
    );
    if (ready) return;
    if (!alive(state.pid) || Date.now() > deadline) {
      die(`サーバーが使える状態にならなかった。ログ: ${join(RUN_DIR, "server.log")}\n${readFileSync(join(RUN_DIR, "server.log"), "utf8")}`);
    }
    await sleep(200);
  }
}

export const stopServer = (state: State) => stopProcess(state.pid, ENTRY);

// 後ろの機能と cleanup も同じ state の pid を読むので、写しではなく渡された物を書き換える。
export async function startServerAgain(state: State): Promise<void> {
  state.pid = startServer(state);
  saveState(state);
  await waitForServer(state);
}

export async function restartServer(state: State, between = () => {}): Promise<void> {
  await stopServer(state);
  between();
  await startServerAgain(state);
}
