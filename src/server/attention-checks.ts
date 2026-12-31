import { existsSync } from "node:fs";
import type { AttentionStore, Checked } from "./attention-store.ts";
import { checkPr, checkWorktree, runCommand, type Command, type PrCheck, type WorktreeCheck } from "./probe.ts";
import { Deferred, Pulls } from "./pulls.ts";

// git と gh に聞き直す間隔。
const RECHECK_MS = 60_000;
// 閉じた PR は開き直されることがあるので、間を空けて聞き直す。
const CLOSED_RECHECK_MS = 10 * 60_000;
const PARALLEL_CHECKS = 4;

export type CheckOptions = { roots: string[]; command?: Command; now?: () => number; owner?: string };

// 上限で読まなかったときは、前の結果を残す。前の結果が無ければ、確かめていないと出す。
function unread(error: unknown): { state: "unknown"; why: string } {
  if (!(error instanceof Deferred)) throw error;
  return { state: "unknown", why: error.message };
}

// 返すのは、前に確かめた結果。古ければ裏で聞き直し、次の呼び出しに反映する。
export class AttentionChecks {
  readonly #store: AttentionStore;
  readonly #roots: string[];
  readonly #command: Command;
  readonly #now: () => number;
  readonly #pulls: Pulls;
  readonly #checking = new Map<string, Promise<void>>();
  readonly #queue: (() => void)[] = [];
  #busy = 0;

  constructor(store: AttentionStore, { roots, command = runCommand, now = Date.now, owner }: CheckOptions) {
    this.#store = store;
    this.#roots = roots;
    this.#command = command;
    this.#now = now;
    this.#pulls = new Pulls(command, now, owner);
  }

  pr(url: string): PrCheck | undefined {
    const { prs } = this.#store.saved;
    const known = prs[url];
    const state = known?.result.state;
    // マージは戻らない。
    if (state !== "MERGED" && this.#stale(known, state === "CLOSED" ? CLOSED_RECHECK_MS : RECHECK_MS)) {
      this.#check(`pr:${url}`, async () => {
        const result = await checkPr(this.#command, url, this.#pulls).catch((error) => {
          const left = unread(error);
          return known?.result ?? left;
        });
        prs[url] = { at: this.#now(), result };
      });
    }
    return known?.result;
  }

  worktree(path: string): WorktreeCheck | undefined {
    const { worktrees, tracked } = this.#store.saved;
    const known = worktrees[path];
    if (this.#stale(known, RECHECK_MS)) {
      this.#check(`work:${path}`, async () => {
        const watched = tracked[path];
        const gone = !existsSync(path);
        const result = await checkWorktree(this.#command, path, this.#roots, watched, this.#pulls).catch((error) => {
          const left = unread(error);
          return known?.result ?? left;
        });
        worktrees[path] = { at: this.#now(), result };
        if (watched) watched.closed = gone && result.state === "resolved" ? new Date().toISOString() : undefined;
      });
    }
    return known?.result;
  }

  async settled(): Promise<void> {
    while (this.#checking.size > 0) await Promise.all(this.#checking.values());
  }

  #stale(known: Checked<unknown> | undefined, after: number): boolean {
    return !known || this.#now() - known.at >= after;
  }

  #check(key: string, run: () => Promise<void>): void {
    if (this.#checking.has(key)) return;
    const task = (async () => {
      if (this.#busy >= PARALLEL_CHECKS) await new Promise<void>((resolve) => this.#queue.push(resolve));
      else this.#busy++;
      try {
        await run();
        this.#store.save();
      } catch (error) {
        console.error(`仕事の後の状態を確かめられなかった: ${String(error)}`);
      } finally {
        const next = this.#queue.shift();
        if (next) next();
        else this.#busy--;
        this.#checking.delete(key);
      }
    })();
    this.#checking.set(key, task);
  }
}
