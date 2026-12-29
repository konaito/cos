import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PrCheck, Tracked, WorktreeCheck } from "./probe.ts";

export type Checked<T> = { at: number; result: T };
// closed は、置き場が消えて片付いたと確かめた時刻。
// adds は、この worktree を作ったコマンド。worktree を消すと、コマンドの時刻からは場所が分からなくなるので控える。
export type Watched = Tracked & { conversationId: string; at: string; closed?: string; adds?: string[] };
type Saved = { acks: Record<string, string>; prs: Record<string, Checked<PrCheck>>; worktrees: Record<string, Checked<WorktreeCheck>>; tracked: Record<string, Watched> };

export class AttentionStore {
  readonly #file: string;
  readonly saved: Saved;

  constructor(home: string) {
    this.#file = join(home, "attention.json");
    this.saved = load(this.#file);
  }

  save(): void {
    mkdirSync(join(this.#file, ".."), { recursive: true });
    const draft = `${this.#file}.new`;
    writeFileSync(draft, JSON.stringify(this.saved));
    renameSync(draft, this.#file);
  }
}

// 読めないときは、何も対応済みでないものとして始める。出しすぎるほうに倒す。読めない控えは名前を変えて残す。
function load(file: string): Saved {
  const empty: Saved = { acks: {}, prs: {}, worktrees: {}, tracked: {} };
  if (!existsSync(file)) return empty;
  try {
    const saved = JSON.parse(readFileSync(file, "utf8")) as Saved;
    if (![saved.acks, saved.prs, saved.worktrees].every((part) => typeof part === "object" && part !== null)) throw new Error("形が違う");
    return { ...saved, tracked: saved.tracked ?? {} };
  } catch (error) {
    console.error(`対応済みの控えを読めないので、全部を出し直す: ${String(error)}`);
    renameSync(file, `${file}.damaged-${Date.now()}`);
    return empty;
  }
}
