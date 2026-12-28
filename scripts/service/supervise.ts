import { lookup } from "node:dns/promises";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { readSettings } from "../../src/server/settings.ts";
import { CappedLog } from "./log.ts";
import { afterExit, EMPTY_HISTORY } from "./policy.ts";

const LOG_MAX_BYTES = 5 * 1024 * 1024;
const LAST_ERROR_CHARS = 500;
const STOP_GRACE_MS = 10_000;
const DNS_RETRY_MS = 10_000;
const RETRY_SCALE = Number(process.env.COS_SERVICE_RETRY_SCALE ?? 1);

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { label: { type: "string" }, dir: { type: "string" }, "wait-dns": { type: "string" } },
});
const { label, dir } = values;
if (!label || !dir || positionals.length === 0) {
  console.error("使い方: supervise.ts --label <名前> --dir <置き場> [--wait-dns <ホスト>] -- <コマンド>");
  process.exit(2);
}

mkdirSync(dir, { recursive: true, mode: 0o700 });
const log = new CappedLog(join(dir, `${label}.log`), LOG_MAX_BYTES);
const statePath = join(dir, `${label}.state.json`);

type State = { state: "waiting_network" | "running" | "retrying" | "given_up" | "stopped"; pid?: number; failures: number; lastError?: string; updatedAt: string };
const lastErrorBefore = existsSync(statePath) ? (JSON.parse(readFileSync(statePath, "utf8")) as State).lastError : undefined;
let state: State = { state: "retrying", failures: 0, lastError: lastErrorBefore, updatedAt: "" };

function save(change: Partial<State>): void {
  state = { ...state, ...change, updatedAt: new Date().toISOString() };
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

let stopping = false;
let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
let wake = () => {};

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    stopping = true;
    wake();
    child?.kill("SIGTERM");
    setTimeout(() => child?.kill("SIGKILL"), STOP_GRACE_MS).unref();
  });
}

function pause(ms: number): Promise<void> {
  if (stopping) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    wake = () => {
      clearTimeout(timer);
      resolve();
    };
  });
}

async function waitForNetwork(host: string): Promise<void> {
  let announced = false;
  while (!stopping) {
    if (await lookup(host).then(() => true, () => false)) return;
    if (!announced) log.line(`${host} を引けない。ネットワークを待つ`);
    announced = true;
    save({ state: "waiting_network", pid: undefined });
    await pause(DNS_RETRY_MS);
  }
}

async function pipe(stream: ReadableStream<Uint8Array>, keep: (text: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    log.write(chunk);
    keep(decoder.decode(chunk, { stream: true }));
  }
}

function configuredNotify(): string[] | undefined {
  try {
    return readSettings().service.notify?.map((part) => part.replace(/^~(?=\/)/, homedir()));
  } catch (error) {
    log.line(String(error));
    return undefined;
  }
}

async function notify(text: string): Promise<void> {
  const given = process.env.COS_SERVICE_NOTIFY ? [process.env.COS_SERVICE_NOTIFY] : configuredNotify();
  if (!given) return log.line("知らせる先が無い（設定の service.notify）");
  const command = [...given, text];
  const code = await Bun.spawn(command, { stdout: "ignore", stderr: "ignore" }).exited.catch(() => 1);
  log.line(code === 0 ? "止めたことを知らせた" : `知らせを送れなかった（終了コード ${code}）`);
}

async function disableSelf(): Promise<void> {
  const target = `gui/${process.getuid?.()}/${label}`;
  const code = await Bun.spawn(["launchctl", "disable", target], { stdout: "ignore", stderr: "ignore" }).exited;
  log.line(`launchctl disable ${target}（終了コード ${code}）`);
}

let history = EMPTY_HISTORY;
while (!stopping) {
  if (values["wait-dns"]) await waitForNetwork(values["wait-dns"]);
  if (stopping) break;

  const startedAt = Date.now();
  let tail = "";
  const keep = (text: string) => {
    tail = (tail + text).slice(-LAST_ERROR_CHARS);
  };
  let code: number | string;
  try {
    child = Bun.spawn(positionals, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    log.line(`起動した pid=${child.pid}: ${positionals.join(" ")}`);
    save({ state: "running", pid: child.pid });
    await Promise.all([pipe(child.stdout, keep), pipe(child.stderr, keep), child.exited]);
    code = child.signalCode ?? child.exitCode ?? "不明";
  } catch (error) {
    code = String(error);
  }
  child = undefined;
  if (stopping) break;

  const verdict = afterExit(history, Date.now() - startedAt, Date.now());
  history = verdict.history;
  const lastError = `終了 ${code}: ${tail.trim()}`;
  log.line(`終わった（${code}）`);
  if (verdict.action === "give_up") {
    save({ state: "given_up", pid: undefined, failures: history.consecutive, lastError });
    log.line(`再起動をやめる: ${verdict.reason}`);
    await notify(`${label} の再起動をやめた。${verdict.reason}。ログ: ${log.path}`);
    await disableSelf();
    process.exit(0);
  }
  save({ state: "retrying", pid: undefined, failures: history.consecutive, lastError });
  await pause(verdict.delayMs * RETRY_SCALE);
}
save({ state: "stopped", pid: undefined });
log.line("止めた");
process.exit(0);
