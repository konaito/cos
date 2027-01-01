import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Session } from "./execguard/judge.ts";
import { work } from "./stalls.ts";

type Note = { startedAt: string; owner: number; ownerStartedAt: string };

const GRACE_MS = 3000;

// PID は使い回されるので、始まった時刻と組にして同じプロセスかを見分ける。
function startOf(pid: number): string | undefined {
  const text = work("ps", () => Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C" }, stdout: "pipe", stderr: "ignore" })).stdout.toString().trim();
  return text === "" ? undefined : text;
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // もう終わっている。
  }
}

// サーバーが立てた claude。サーバーが落ちると claude だけが動き続け、続きを頼んだときに同じ bot が2つになるので、控えて止める。
export class ClaudeProcesses {
  readonly #dir: string;
  readonly #live = new Set<number>();
  readonly #sessions = new Map<number, Session>();
  readonly #me = startOf(process.pid) ?? "";

  constructor(home: string) {
    this.#dir = join(home, "claude-processes");
  }

  spawn({ command, args, cwd, env, signal }: SpawnOptions, onStderr: (text: string) => void, session?: Session): SpawnedProcess {
    const child: ChildProcess = spawn(command, args, { cwd, env: env as NodeJS.ProcessEnv, signal, stdio: ["pipe", "pipe", "pipe"], detached: true });
    child.stderr!.on("data", (data) => onStderr(String(data)));
    const { pid } = child;
    if (pid !== undefined) {
      const file = join(this.#dir, String(pid));
      try {
        mkdirSync(this.#dir, { recursive: true });
        const note: Note = { startedAt: startOf(pid) ?? "", owner: process.pid, ownerStartedAt: this.#me };
        // 書きかけの控えでは止められないので、別の名前に書いてから替える。
        writeFileSync(`${file}.new`, JSON.stringify(note));
        renameSync(`${file}.new`, file);
      } catch (error) {
        // 控えの無い claude は、サーバーが落ちると止められず、同じ bot が2つになる。
        signalGroup(pid, "SIGKILL");
        child.once("error", () => {});
        throw new Error(`claude の保存データを書けないので、始めません（${(error as { code?: string }).code ?? String(error)}）`);
      }
      this.#live.add(pid);
      if (session) this.#sessions.set(pid, session);
      child.once("exit", () => {
        this.#live.delete(pid);
        this.#sessions.delete(pid);
        // ここで投げると、サーバーごと落ちる。残った控えは、次に立てたときに捨てる。
        try {
          rmSync(file, { force: true });
        } catch (error) {
          console.error(`claude の控え ${file} を消せない: ${String(error)}`);
        }
      });
    }
    return child as unknown as SpawnedProcess;
  }

  sessionOf(pid: number): Session | undefined {
    return this.#sessions.get(pid);
  }

  // サーバーが終わるとき。控えは残し、止まり切らなかった分を次に立てたときに止める。
  stopAll(): void {
    for (const pid of this.#live) signalGroup(pid, "SIGTERM");
  }

  // 落ちたサーバーが残した分だけを止める。動いているサーバーの分には触らない。
  async stopLeftovers(): Promise<number> {
    const left = this.#leftovers();
    for (const pid of left) signalGroup(pid, "SIGTERM");
    const deadline = Date.now() + GRACE_MS;
    while (left.some((pid) => startOf(pid) !== undefined) && Date.now() < deadline) await Bun.sleep(100);
    for (const pid of left) {
      if (startOf(pid) !== undefined) signalGroup(pid, "SIGKILL");
      rmSync(join(this.#dir, String(pid)), { force: true });
    }
    return left.length;
  }

  #leftovers(): number[] {
    if (!existsSync(this.#dir)) return [];
    return readdirSync(this.#dir).filter((name) => /^\d+$/.test(name)).flatMap((name) => {
      const file = join(this.#dir, name);
      const pid = Number(name);
      let note: Partial<Note> = {};
      try {
        note = JSON.parse(readFileSync(file, "utf8")) as Note;
      } catch {
        // 書きかけの控えでは、同じプロセスかを確かめられないので止めない。
      }
      if (note.owner !== undefined && startOf(note.owner) === note.ownerStartedAt) return [];
      if (note.startedAt && startOf(pid) === note.startedAt) return [pid];
      rmSync(file, { force: true });
      return [];
    });
  }
}

export type Host = { on(event: string, listener: (...args: unknown[]) => void): unknown; exit(code: number): void };

// どこかで投げ落とした失敗で、サーバーごと落とさない。落ちると、動いている返事と bot が全部途中で終わる。
// 終わるときは、立てた claude を止める。止め切らなかった分は、次に立てたときに控えから止める。
export function surviveFaults(processes: ClaudeProcesses, host: Host = process as unknown as Host): void {
  host.on("uncaughtException", (error) => console.error("拾われなかった例外（サーバーは動かし続ける）:", error));
  host.on("unhandledRejection", (reason) => console.error("拾われなかった失敗（サーバーは動かし続ける）:", reason));
  // SIGHUP は、サーバーを立てたターミナルを閉じたときに来る。claude は別の組なので、止めないと残る。
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    host.on(signal, () => {
      processes.stopAll();
      host.exit(0);
    });
  }
  host.on("exit", () => processes.stopAll());
}
