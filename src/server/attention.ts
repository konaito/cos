import type { AttentionItem, AttentionState } from "../shared/attention.ts";
import { AttentionChecks, type CheckOptions } from "./attention-checks.ts";
import { byPriority, damagedItem, failedItem, prItem, reviewItem, unreadableItem, worktreeItem, type ConversationLog } from "./attention-items.ts";
import { readLog, startedJobs } from "./attention-log.ts";
import { AttentionStore } from "./attention-store.ts";
import { keepLatest, WorktreeTrail, type Sighting } from "./attention-trail.ts";

export type AttentionSource = {
  conversations: () => { id: string; title: string; running: boolean; replying: boolean; lastStatus?: string; updatedAt?: string }[];
  events: (id: string) => ConversationLog;
  isRunning: (id: string, jobId: string) => boolean;
  waiting: () => number;
};

export class Attention {
  readonly #store: AttentionStore;
  readonly #checks: AttentionChecks;

  constructor(
    home: string,
    private readonly source: AttentionSource,
    private readonly options: CheckOptions & { owner?: string },
  ) {
    this.#store = new AttentionStore(home);
    this.#checks = new AttentionChecks(this.#store, options);
  }

  ack(key: string, fingerprint: string): void {
    this.#store.saved.acks[key] = fingerprint;
    this.#store.save();
  }

  // 返すのは、いま分かっていること。git と gh の確かめは裏で進め、次の呼び出しに反映する。
  state(): AttentionState {
    const { acks, tracked } = this.#store.saved;
    const before = JSON.stringify(tracked);
    const running = { bots: 0, replies: 0, waiting: this.source.waiting() };
    const items: AttentionItem[] = [];
    const push = (item: AttentionItem | undefined) => {
      if (item && acks[item.key] !== item.fingerprint) items.push(item);
    };
    const prs = new Map<string, Sighting>();
    const trail = new WorktreeTrail(tracked, this.options.roots);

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
      running.bots += startedJobs(log.events).filter(isRunning).length;
      const found = readLog(log.events, { isRunning, owner: this.options.owner, unwrittenFrom: log.unwrittenFrom, savedAt: log.savedAt });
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
    if (JSON.stringify(tracked) !== before) this.#store.save();

    for (const sighting of prs.values()) push(prItem(sighting, this.#checks.pr(sighting.value)));

    return { items: items.sort(byPriority), running };
  }

  // 裏で進めている確かめが終わるまで待つ。試験で使う。
  settled(): Promise<void> {
    return this.#checks.settled();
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
