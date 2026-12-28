import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { ATTENTION_KINDS, type AttentionItem, type AttentionState } from "../shared/attention.ts";
import type { LogEvent } from "../shared/protocol.ts";
import { readLog, type Found } from "./attention-log.ts";
import { checkPr, checkWorktree, runCommand, type Command, type PrCheck, type WorktreeCheck } from "./probe.ts";

// git と gh に聞き直す間隔。
const RECHECK_MS = 60_000;
// 閉じた PR は開き直されることがあるので、間を空けて聞き直す。
const CLOSED_RECHECK_MS = 10 * 60_000;
const PARALLEL_CHECKS = 4;

export type AttentionSource = {
  conversations: () => { id: string; title: string; running: boolean; replying: boolean; lastStatus?: string }[];
  events: (id: string) => { events: LogEvent[]; damaged: boolean };
  isRunning: (id: string, jobId: string) => boolean;
  waiting: () => number;
};

type Checked<T> = { at: number; result: T };
type Saved = { acks: Record<string, string>; prs: Record<string, Checked<PrCheck>>; worktrees: Record<string, Checked<WorktreeCheck>> };

export class Attention {
  readonly #file: string;
  readonly #saved: Saved;
  readonly #checking = new Map<string, Promise<void>>();
  #queue: (() => void)[] = [];
  #busy = 0;

  constructor(
    home: string,
    private readonly source: AttentionSource,
    private readonly options: { roots: string[]; owner?: string; command?: Command; now?: () => number },
  ) {
    this.#file = join(home, "attention.json");
    this.#saved = load(this.#file);
  }

  ack(key: string, fingerprint: string): void {
    this.#saved.acks[key] = fingerprint;
    this.#save();
  }

  // 返すのは、いま分かっていること。git と gh の確かめは裏で進め、次の呼び出しに反映する。
  state(): AttentionState {
    const { acks } = this.#saved;
    const items: AttentionItem[] = [];
    const prs = new Map<string, Found & { conversationId: string; title: string }>();
    const worktrees = new Map<string, Found & { conversationId: string; title: string }>();
    const running = { bots: 0, replies: 0, waiting: this.source.waiting() };
    const push = (item: AttentionItem) => {
      if (acks[item.key] !== item.fingerprint) items.push(item);
    };

    const conversations = this.source.conversations();
    for (const { id, title, running: busy, replying, lastStatus } of conversations) {
      const { events, damaged } = this.source.events(id);
      const base = { conversationId: id, conversationTitle: title };
      if (replying) running.replies++;
      const started = new Set(events.flatMap((event) => (event.kind === "job_started" || event.kind === "job_resumed" ? [event.jobId] : [])));
      running.bots += [...started].filter((jobId) => this.source.isRunning(id, jobId)).length;
      // 動いたことがあるのに控えが空なら、作り直せていない。
      const lost = events.length === 0 && lastStatus !== undefined;
      if (damaged || lost) push({ ...base, key: `damaged:${id}`, fingerprint: "damaged", kind: "failed", text: "会話の控えが壊れているか無いので、仕事の状態を確かめられない", check: "unknown", since: events.at(-1)?.at ?? "" });

      const found = readLog(events, { running: busy, isRunning: (jobId) => this.source.isRunning(id, jobId), owner: this.options.owner });
      // 控えの番号は作り直すと変わるので、対応済みの境目は時刻で持つ。
      const failedKey = `failed:${id}`;
      const failed = found.failed.filter((mark) => mark.at > (acks[failedKey] ?? ""));
      const last = failed.at(-1);
      if (last) push({ ...base, key: failedKey, fingerprint: last.at, kind: "failed", text: failed.length > 1 ? `${last.text}。ほか${failed.length - 1}件` : last.text, jobId: last.jobId, since: failed[0]!.at });
      const review = found.review;
      const reviewKey = `review:${id}`;
      if (review && review.at > (acks[reviewKey] ?? "")) push({ ...base, key: reviewKey, fingerprint: review.at, kind: "review", text: review.text, jobId: review.jobId, since: review.at });
      // 同じ PR と worktree は、最後に触れた会話に1件だけ出す。
      for (const [map, list] of [[prs, found.prs], [worktrees, found.worktrees]] as const) {
        for (const entry of list) {
          const known = map.get(entry.value);
          if (!known || known.at < entry.at) map.set(entry.value, { ...entry, conversationId: id, title });
        }
      }
    }

    for (const [path, { at, conversationId, title }] of worktrees) {
      const checked = this.#worktree(path);
      const result = checked?.result;
      if (result?.state === "resolved") continue;
      if (result?.state === "in_pr") {
        if (!prs.has(result.url)) prs.set(result.url, { value: result.url, at, conversationId, title });
        continue;
      }
      // 動いている会話の worktree は、bot が作業している途中。
      if (conversations.some((conversation) => conversation.id === conversationId && conversation.running)) continue;
      push({
        conversationId,
        conversationTitle: title,
        key: `work:${path}`,
        fingerprint: result?.state === "unshipped" ? result.mark : (result?.state ?? "pending"),
        kind: "unshipped",
        text: `${basename(path)}: ${result === undefined ? "状態を確かめている" : result.why}`,
        check: result === undefined ? "pending" : result.state === "unknown" ? "unknown" : undefined,
        since: at,
      });
    }

    for (const [url, { at, conversationId, title }] of prs) {
      const result = this.#pr(url)?.result;
      if (result?.state === "MERGED" || result?.state === "CLOSED") continue;
      const name = url.replace("https://github.com/", "").replace("/pull/", "#");
      push({
        conversationId,
        conversationTitle: title,
        key: `pr:${url}`,
        fingerprint: result?.state === "OPEN" ? result.head : (result?.state ?? "pending"),
        kind: "pr",
        text: result === undefined ? `${name}: 状態を確かめている` : result.state === "unknown" ? `${name}: 状態を確かめられない（${result.why}）` : `${name} がマージされていない`,
        url,
        check: result === undefined ? "pending" : result.state === "unknown" ? "unknown" : undefined,
        since: at,
      });
    }

    const rank = (item: AttentionItem) => ATTENTION_KINDS.indexOf(item.kind);
    items.sort((a, b) => rank(a) - rank(b) || b.since.localeCompare(a.since));
    return { items, running };
  }

  // 裏で進めている確かめが終わるまで待つ。試験で使う。
  async settled(): Promise<void> {
    while (this.#checking.size > 0) await Promise.all(this.#checking.values());
  }

  #now(): number {
    return (this.options.now ?? Date.now)();
  }

  #pr(url: string): Checked<PrCheck> | undefined {
    const known = this.#saved.prs[url];
    const state = known?.result.state;
    // マージは戻らない。
    if (state !== "MERGED" && this.#stale(known, state === "CLOSED" ? CLOSED_RECHECK_MS : RECHECK_MS)) {
      this.#check(`pr:${url}`, async () => {
        this.#saved.prs[url] = { at: this.#now(), result: await checkPr(this.options.command ?? runCommand, url) };
      });
    }
    return known;
  }

  #worktree(path: string): Checked<WorktreeCheck> | undefined {
    const known = this.#saved.worktrees[path];
    if (this.#stale(known, RECHECK_MS)) {
      this.#check(`work:${path}`, async () => {
        this.#saved.worktrees[path] = { at: this.#now(), result: await checkWorktree(this.options.command ?? runCommand, path, this.options.roots) };
      });
    }
    return known;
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
        this.#save();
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

  #save(): void {
    mkdirSync(join(this.#file, ".."), { recursive: true });
    const draft = `${this.#file}.new`;
    writeFileSync(draft, JSON.stringify(this.#saved));
    renameSync(draft, this.#file);
  }
}

// 読めないときは、何も対応済みでないものとして始める。出しすぎるほうに倒す。読めない控えは名前を変えて残す。
function load(file: string): Saved {
  const empty: Saved = { acks: {}, prs: {}, worktrees: {} };
  if (!existsSync(file)) return empty;
  try {
    const saved = JSON.parse(readFileSync(file, "utf8")) as Saved;
    if (![saved.acks, saved.prs, saved.worktrees].every((part) => typeof part === "object" && part !== null)) throw new Error("形が違う");
    return saved;
  } catch (error) {
    console.error(`対応済みの控えを読めないので、全部を出し直す: ${String(error)}`);
    renameSync(file, `${file}.damaged-${Date.now()}`);
    return empty;
  }
}
