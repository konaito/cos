import { homedir, userInfo } from "node:os";
import { StringDecoder } from "node:string_decoder";
import type { CommandStatus, PersistedBody } from "../shared/protocol.ts";
import type { ClaudeProcesses } from "./processes.ts";

// 控えに残す出力の上限（字）。超えた分は、終わりに最後の部分だけを残す。
export const OUTPUT_LIMIT = 100_000;
export const TAIL_LIMIT = 8_000;
export const MAX_RUNNING = 8;
const FLUSH_MS = 200;
const KILL_MS = 2_000;
// 後ろで動き続けるプロセスが出力の口を持ったままでも、シェルが終わったら締める。
const DRAIN_MS = 500;

// 持ち主のターミナルと同じ設定は、ログインシェルに読ませる。サーバーの環境変数は渡さない。
export function terminalEnv(source: Record<string, string | undefined> = process.env): Record<string, string> {
  const env: Record<string, string> = { HOME: homedir(), USER: userInfo().username, LOGNAME: userInfo().username, SHELL: shellPath(source), LANG: source.LANG ?? "ja_JP.UTF-8", PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TERM: "dumb", PAGER: "cat", GIT_PAGER: "cat", GH_PAGER: "cat", GIT_TERMINAL_PROMPT: "0" };
  for (const key of ["TMPDIR", "SSH_AUTH_SOCK", "ZDOTDIR"]) if (source[key]) env[key] = source[key];
  return env;
}

export const shellPath = (source: Record<string, string | undefined> = process.env) => (source.SHELL?.endsWith("/zsh") ? source.SHELL : "/bin/zsh");

const ESCAPES = /\x1b(\[[0-?]*[ -\/]*[@-~]|\][^\x07\x1b]*(\x07|\x1b\\)|[ -\/]*[0-Z\\^-~])/g;
// 色などの制御は落とす。区切りで割れた分は、次に回す。
export function cleanOutput(text: string): { clean: string; rest: string } {
  const stripped = text.replace(ESCAPES, "");
  const open = stripped.lastIndexOf("\x1b");
  const cut = open >= 0 && stripped.length - open < 200 ? open : stripped.length;
  return { clean: stripped.slice(0, cut).replace(/\r\n/g, "\n").replace(/[\x00-\x07\x0b\x0c\x0e-\x1f\x7f]/g, ""), rest: stripped.slice(cut) };
}

type Run = { key: string; pid: number; stopped: boolean; done: Promise<void> };

const live = new Set<number>();
// 対話のシェルは SIGTERM を無視して次の行へ進むので、サーバーが終わるときはシェルを先に落とす。
process.on("exit", () => {
  for (const pid of live) signal(pid, "SIGKILL");
});

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch {
    // もう終わっている。
  }
}

export type ShellPorts = {
  append: (body: PersistedBody) => void;
  // stopped は、持ち主が止めた。
  ended: (stopped: boolean) => void;
};

// 会話1つの中で動いている、持ち主のコマンド。
export class ShellRuns {
  readonly #running = new Map<string, Run>();

  constructor(
    private readonly processes: ClaudeProcesses,
    private readonly ports: ShellPorts,
    private readonly env: () => Record<string, string> = terminalEnv,
  ) {}

  get running(): boolean {
    return this.#running.size > 0;
  }

  has(commandId: string): boolean {
    return this.#running.has(commandId);
  }

  holds(textSeq: number, offset: number): boolean {
    return [...this.#running.values()].some((run) => run.key === `${textSeq}:${offset}`);
  }

  async settled(): Promise<void> {
    await Promise.all([...this.#running.values()].map((run) => run.done));
  }

  start(commandId: string, textSeq: number, offset: number, code: string): void {
    const started = Date.now();
    const mark = `__cos_${crypto.randomUUID()}__`;
    const env = this.env();
    this.ports.append({ kind: "command_started", commandId, textSeq, offset, code });

    let written = 0;
    let omitted = 0;
    let tail = "";
    let pending = "";
    let rest = "";
    let preamble: string | undefined = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(timer);
      timer = undefined;
      if (pending === "") return;
      const room = OUTPUT_LIMIT - written;
      const chunk = pending.slice(0, Math.max(0, room));
      omitted += pending.length - chunk.length;
      written += chunk.length;
      if (omitted > 0) tail = (tail + pending.slice(chunk.length)).slice(-TAIL_LIMIT);
      pending = "";
      if (chunk !== "") this.ports.append({ kind: "command_output", commandId, chunk });
    };
    const take = (text: string) => {
      // rc ファイルが出す文は、印より前なので捨てる。
      if (preamble !== undefined) {
        preamble += text;
        const at = preamble.indexOf(mark);
        if (at < 0) return;
        text = preamble.slice(at + mark.length);
        preamble = undefined;
      }
      const cleaned = cleanOutput(rest + text);
      rest = cleaned.rest;
      pending += cleaned.clean;
      if (pending.length >= 16_000) flush();
      else if (pending !== "") timer ??= setTimeout(flush, FLUSH_MS);
    };
    const finish = (status: CommandStatus, exitCode: number | undefined, reason?: string) => {
      flush();
      const dropped = omitted - tail.length;
      this.ports.append({ kind: "command_finished", commandId, status, exitCode, reason, durationMs: Date.now() - started, ...(omitted > 0 ? { tail, omitted: Math.max(0, dropped) } : {}) });
    };

    let done = () => {};
    const run: Run = { key: `${textSeq}:${offset}`, pid: 0, stopped: false, done: new Promise((resolve) => (done = resolve)) };
    const close = (status: CommandStatus, exitCode: number | undefined, reason?: string) => {
      live.delete(run.pid);
      this.#running.delete(commandId);
      try {
        finish(status, exitCode, reason);
        this.ports.ended(run.stopped);
      } catch (error) {
        console.error(`コマンドの終わりを残せなかった: ${String(error)}`);
      }
      done();
    };
    this.#running.set(commandId, run);
    try {
      let errors = "";
      const child = this.processes.spawn(
        { command: env.SHELL ?? "/bin/zsh", args: ["-l", "-i", "-c", `exec 2>&1; printf %s ${mark}\n${code}`], cwd: env.HOME, env, signal: new AbortController().signal },
        (text) => (errors = (errors + text).slice(-2000)),
      );
      const stdout = child.stdout as unknown as import("node:stream").Readable;
      const decoder = new StringDecoder("utf8");
      stdout.on("data", (data: Buffer) => take(decoder.write(data)));
      // 入力は無い。読もうとするコマンドは、すぐに終わりを受け取る。
      child.stdin.end();
      const pid = (child as unknown as { pid?: number }).pid;
      if (pid !== undefined) {
        run.pid = pid;
        live.add(pid);
      }
      let ended = false;
      const end = (exitCode: number | null, killed: NodeJS.Signals | null) => {
        if (ended) return;
        ended = true;
        stdout.destroy();
        take(decoder.end());
        const status: CommandStatus = run.stopped ? "stopped" : exitCode === 0 ? "done" : "failed";
        if (preamble !== undefined) pending += cleanOutput(errors + preamble).clean;
        close(status, exitCode ?? undefined, exitCode === null && !run.stopped ? `${killed} で終了した` : undefined);
      };
      child.on("exit", (exitCode, killed) => {
        const drain = setTimeout(() => end(exitCode, killed), DRAIN_MS);
        stdout.once("close", () => {
          clearTimeout(drain);
          end(exitCode, killed);
        });
        if (stdout.destroyed) {
          clearTimeout(drain);
          end(exitCode, killed);
        }
      });
      child.on("error", (error) => {
        if (ended) return;
        ended = true;
        close("failed", undefined, `実行できなかった: ${String(error)}`);
      });
    } catch (error) {
      close("failed", undefined, `実行できなかった: ${String(error)}`);
    }
  }

  stop(commandId: string): boolean {
    const run = this.#running.get(commandId);
    if (!run || run.pid === 0) return false;
    run.stopped = true;
    const { pid } = run;
    // 先にシェルを落として次の行へ進ませず、残りの組には片付ける間を渡す。
    signal(pid, "SIGKILL");
    signal(-pid, "SIGTERM");
    setTimeout(() => signal(-pid, "SIGKILL"), KILL_MS).unref();
    return true;
  }
}
