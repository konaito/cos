import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Note = { startedAt: string; owner: number; ownerStartedAt: string };

const GRACE_MS = 3000;

// PID は使い回されるので、始まった時刻と組にして同じプロセスかを見分ける。
function startOf(pid: number): string | undefined {
  const text = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C" }, stdout: "pipe", stderr: "ignore" }).stdout.toString().trim();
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
  readonly #me = startOf(process.pid) ?? "";

  constructor(home: string) {
    this.#dir = join(home, "claude-processes");
  }

  spawn({ command, args, cwd, env, signal }: SpawnOptions, onStderr: (text: string) => void): SpawnedProcess {
    const child: ChildProcess = spawn(command, args, { cwd, env: env as NodeJS.ProcessEnv, signal, stdio: ["pipe", "pipe", "pipe"], detached: true });
    child.stderr!.on("data", (data) => onStderr(String(data)));
    const { pid } = child;
    if (pid !== undefined) {
      const file = join(this.#dir, String(pid));
      mkdirSync(this.#dir, { recursive: true });
      const note: Note = { startedAt: startOf(pid) ?? "", owner: process.pid, ownerStartedAt: this.#me };
      writeFileSync(file, JSON.stringify(note));
      this.#live.add(pid);
      child.once("exit", () => {
        this.#live.delete(pid);
        rmSync(file, { force: true });
      });
    }
    return child as unknown as SpawnedProcess;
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
