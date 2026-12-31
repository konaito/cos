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

function asDeferred(error: unknown): Deferred {
  if (!(error instanceof Deferred)) throw error;
  return error;
}

// 上限で読まなかった回は、前の結果のうち、項目を出すものだけを残す。
// 片付いた、PR に任せる、の結果を残すと、読んでいないコミットの項目が消える。
function unreadWorktree(known: WorktreeCheck | undefined, { message, mark }: Deferred): WorktreeCheck {
  return known?.state === "unshipped" ? { ...known, mark: mark ?? known.mark } : { state: "unknown", why: message, mark };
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
        let early = 0;
        const result = await checkPr(this.#command, url, this.#pulls).catch((error): PrCheck => {
          const { message } = asDeferred(error);
          // 閉じた PR の項目は出ないので、読めなかった回は、開いた PR と同じ間隔で聞き直す。
          if (known?.result.state === "CLOSED") early = CLOSED_RECHECK_MS - RECHECK_MS;
          return known?.result ?? { state: "unknown", why: message };
        });
        prs[url] = { at: this.#now() - early, result };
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
        const result = await checkWorktree(this.#command, path, this.#roots, watched, this.#pulls).catch((error) => unreadWorktree(known?.result, asDeferred(error)));
        worktrees[path] = { at: this.#now(), result };
        if (watched) watched.closed = gone && result.state === "resolved" ? new Date().toISOString() : undefined;
      });
    }
    return known?.result;
  }

  async settled(): Promise<void> {
    while (this.#checking.size > 0) await Promise.all(this.#checking.values());
  }

  #save(): void {
    try {
      this.#store.save();
    } catch (error) {
      console.error(`確かめた結果を控えられなかった: ${String(error)}`);
    }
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
      } catch (error) {
        console.error(`仕事の後の状態を確かめられなかった: ${String(error)}`);
      } finally {
        const next = this.#queue.shift();
        if (next) next();
        else this.#busy--;
        this.#checking.delete(key);
        // 控えは百KBを超える。確かめは数百件が続けて終わるので、1件ごとには書かず、出そろってから書く。
        if (this.#checking.size === 0) this.#save();
      }
    })();
    this.#checking.set(key, task);
  }
}
