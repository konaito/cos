import type { AttentionItem, AttentionState } from "../shared/attention.ts";
import { AttentionChecks, type CheckOptions } from "./attention-checks.ts";
import { byPriority, damagedItem, failedItem, prItem, reviewItem, unreadableItem, worktreeItem, type ConversationLog } from "./attention-items.ts";
import { readLog, startedJobs, type FromLog } from "./attention-log.ts";
import { AttentionStore } from "./attention-store.ts";
import { keepLatest, WorktreeScan, WorktreeTrail, type Sighting } from "./attention-trail.ts";
import { work } from "./stalls.ts";

export type AttentionSource = {
  conversations: () => { id: string; title: string; running: boolean; replying: boolean; lastStatus?: string; updatedAt?: string }[];
  events: (id: string) => ConversationLog;
  isRunning: (id: string, jobId: string) => boolean;
  waiting: () => number;
};

type Kept = { revision?: number; started: string[]; key?: string; found?: FromLog };

export class Attention {
  readonly #store: AttentionStore;
  readonly #checks: AttentionChecks;
  readonly #kept = new Map<string, Kept>();
  readonly #scan: WorktreeScan;
  #written: string;

  constructor(
    home: string,
    private readonly source: AttentionSource,
    private readonly options: CheckOptions & { owner?: string },
  ) {
    this.#store = new AttentionStore(home);
    this.#checks = new AttentionChecks(this.#store, options);
    this.#scan = new WorktreeScan(options.roots);
    this.#written = JSON.stringify(this.#store.saved.tracked);
  }

  ack(key: string, fingerprint: string): void {
    this.#store.saved.acks[key] = fingerprint;
    this.#store.save();
  }

  // 返すのは、いま分かっていること。git と gh の確かめは裏で進め、次の呼び出しに反映する。
  state(): AttentionState {
    return work("attention", () => this.#compute());
  }

  #compute(): AttentionState {
    const { acks, tracked } = this.#store.saved;
    const running = { bots: 0, replies: 0, waiting: this.source.waiting() };
    const items: AttentionItem[] = [];
    const push = (item: AttentionItem | undefined) => {
      if (item && acks[item.key] !== item.fingerprint) items.push(item);
    };
    const prs = new Map<string, Sighting>();
    const trail = new WorktreeTrail(tracked, this.#scan);

    const conversations = this.source.conversations();
    for (const { id, title, replying, lastStatus, updatedAt = "" } of conversations) {
      const place = { conversationId: id, conversationTitle: title };
      if (replying) running.replies++;
      const log = this.#read(id);
      if (!log) {
        push(unreadableItem(place, updatedAt));
        continue;
      }
      const isRunning = (jobId: string) => this.source.isRunning(id, jobId);
      const { found, bots } = this.#found(id, log, isRunning);
      running.bots += bots;
      push(damagedItem(place, log, lastStatus));
      push(failedItem(place, found.failed, acks));
      push(reviewItem(place, found.review, acks));
      for (const pr of found.prs) keepLatest(prs, { ...pr, ...place });
      for (const add of found.adds) trail.follow(add, place);
    }

    for (const sighting of trail.sightings(conversations)) {
      const result = this.#checks.worktree(sighting.value);
      if (result?.state === "resolved") continue;
      if (result?.state === "in_pr") {
        for (const url of [result.url, ...(result.more ?? [])]) if (!prs.has(url)) prs.set(url, { ...sighting, value: url });
      } else if (!sighting.working) push(worktreeItem(sighting, result));
    }
    this.#saveTracked(tracked);

    for (const sighting of prs.values()) push(prItem(sighting, this.#checks.pr(sighting.value)));

    return { items: items.sort(byPriority), running };
  }

  // tracked は百KBを超える。前後で2回文字列にせず、前に書いた形と比べる。
  #saveTracked(tracked: object): void {
    const text = JSON.stringify(tracked);
    if (text === this.#written) return;
    this.#written = text;
    this.#store.save();
  }

  // 裏で進めている確かめが終わるまで待つ。試験で使う。
  settled(): Promise<void> {
    return this.#checks.settled();
  }

  // 画面は数秒ごとに聞くので、控えも動いている bot も変わらない会話は、前に読んだ結果を使う。
  // 全部の会話を毎回読み直すと、混んだ Mac ではサーバーの順番が回らず、会話の配信まで何十秒も待たされる。
  #found(id: string, log: ConversationLog, isRunning: (jobId: string) => boolean): { found: FromLog; bots: number } {
    const { events, revision, unwrittenFrom, savedAt } = log;
    const known = this.#kept.get(id);
    const kept: Kept = known && revision !== undefined && known.revision === revision ? known : { revision, started: startedJobs(events) };
    this.#kept.set(id, kept);
    const running = kept.started.filter(isRunning);
    const key = JSON.stringify([running, unwrittenFrom, savedAt]);
    if (kept.key !== key) {
      kept.found = readLog(events, { isRunning, owner: this.options.owner, unwrittenFrom, savedAt });
      kept.key = key;
    }
    return { found: kept.found!, bots: running.length };
  }

  // 1つ読めないだけで、ほかの会話の分まで出なくならないようにする。
  #read(id: string): ConversationLog | undefined {
    try {
      return this.source.events(id);
    } catch (error) {
      console.error(`会話 ${id} を読めない: ${String(error)}`);
      return undefined;
    }
  }
}
