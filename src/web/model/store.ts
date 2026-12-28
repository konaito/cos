import { useEffect, useMemo, useSyncExternalStore } from "react";
import { REPLAY_ENDED, REPLAY_STARTED, type StreamEvent } from "../../shared/protocol.ts";
import { api, ApiError } from "../lib/api.ts";
import { applyEvent, closeInterrupted, EMPTY_TIMELINE, lastRun, withoutDrafts, type Timeline } from "./timeline.ts";

export type Connection = "connecting" | "open" | "lost";

export type ConversationSnapshot = {
  id: string;
  timeline: Timeline;
  connection: Connection;
  loaded: boolean;
  missing: boolean;
  // つなぎ始めてから、過去の分がまだ届き終わっていない。
  waiting: boolean;
};

const FLUSH_MS = 40;
const DEAD_CONFIRM_MS = 600;
const RECONNECT_MS = 3000;
const VERIFY_RETRY_MS = 2000;
// EventSource は切れると約3秒でつなぎ直す。Mac のネットワークのインターフェースが増減するたびに
// 一度切れるので（2026-12-27、仮想マシンの起動のたびに起きた）、すぐには「切れた」と見せない。
const LOST_GRACE_MS = 5000;
// EventSource の onopen が遅れても、記録が空の会話はすぐ使えるようにする。
// 記録のある会話は過去の分がすぐ届くので、この時間を待っても届かなければ空とみなす。
const EMPTY_LOG_GRACE_MS = 150;
// 公開の経路では、1つの要求だけが何秒も返らないことがある（2026-12-28、5.9KBの一覧が8秒返らない間に、別の要求は0.3秒で返った）。
// 返事の無い接続は捨ててつなぎ直す。遅いだけの経路を混ませないよう、待つ時間は倍に伸ばす。
const NO_ANSWER_MS = 8000;
const NO_ANSWER_MAX_MS = 64_000;
const KEPT_CONVERSATIONS = 20;
// 過去の分の終わりを知らせない古いサーバーでは、届くのが途切れたら終わりとみなす。流れ続けるときは上限で切る。
const OLD_SERVER_QUIET_MS = 500;
const OLD_SERVER_MAX_MS = 3000;

export class ConversationStore {
  private raw: Timeline = EMPTY_TIMELINE;
  private snapshot: ConversationSnapshot;
  private listeners = new Set<() => void>();
  private source?: EventSource;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private confirmTimer?: ReturnType<typeof setTimeout>;
  private connection: Connection = "connecting";
  private opened = false;
  private liveRunId?: string;
  private deadRunId?: string;
  private checkingRunId?: string;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private emptyTimer?: ReturnType<typeof setTimeout>;
  private verifyRetryTimer?: ReturnType<typeof setTimeout>;
  private lostTimer?: ReturnType<typeof setTimeout>;
  private knownEmpty = false;
  private missing = false;
  private generation = 0;
  private cursor = "0";
  private waiting = false;
  private complete = false;
  private announced = false;
  private quietTimer?: ReturnType<typeof setTimeout>;
  private quietDeadline = 0;
  private patience = NO_ANSWER_MS;
  private answerTimer?: ReturnType<typeof setTimeout>;

  constructor(readonly id: string) {
    this.snapshot = { id, timeline: EMPTY_TIMELINE, connection: "connecting", loaded: false, missing: false, waiting: false };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): ConversationSnapshot => this.snapshot;

  start(): void {
    if (this.source) return;
    const generation = ++this.generation;
    const source = new EventSource(api.eventsUrl(this.id, this.cursor));
    this.source = source;
    this.waiting = true;
    this.awaitAnswer();
    this.flush();
    source.onopen = () => {
      if (generation !== this.generation) return;
      clearTimeout(this.lostTimer);
      this.lostTimer = undefined;
      this.patience = NO_ANSWER_MS;
      this.announced = false;
      if (this.waiting) this.awaitQuiet(true);
      this.connection = "open";
      this.opened = true;
      this.liveRunId = undefined;
      this.scheduleFlush();
    };
    // サーバーが始めから流し直すとき。控えが作り直されたり欠けたりしていると、前に持っていた分と番号が合わない。
    source.addEventListener(REPLAY_STARTED, () => {
      if (generation !== this.generation) return;
      this.announced = true;
      clearTimeout(this.quietTimer);
    });
    source.addEventListener(REPLAY_ENDED, () => {
      if (generation === this.generation) this.finishReplay();
    });
    source.addEventListener("reset", () => {
      if (generation !== this.generation) return;
      this.complete = false;
      this.waiting = true;
      this.awaitAnswer();
      this.awaitQuiet(true);
      this.raw = EMPTY_TIMELINE;
      this.cursor = "0";
      this.liveRunId = undefined;
      this.deadRunId = undefined;
      this.scheduleFlush();
    });
    source.onmessage = (message) => {
      if (generation !== this.generation) return;
      if (message.lastEventId !== "") this.cursor = message.lastEventId;
      if (this.waiting) {
        this.awaitAnswer();
        this.awaitQuiet(false);
      }
      const next = applyEvent(this.raw, JSON.parse(message.data as string) as StreamEvent);
      if (next === this.raw) return;
      this.raw = next;
      this.scheduleFlush();
    };
    source.onerror = () => {
      if (generation !== this.generation) return;
      if (this.connection === "open") {
        this.connection = "connecting";
        this.scheduleFlush();
      }
      this.lostTimer ??= setTimeout(() => {
        this.lostTimer = undefined;
        if (this.connection === "open") return;
        this.connection = "lost";
        this.flush();
      }, LOST_GRACE_MS);
      if (source.readyState === EventSource.CLOSED) this.recover(generation);
    };
    if (!this.opened) this.probeEmpty(generation);
  }

  private isMissing(generation: number, error: unknown): boolean {
    if (generation !== this.generation || !(error instanceof ApiError) || error.status !== 404) return false;
    this.missing = true;
    this.source?.close();
    this.source = undefined;
    this.flush();
    return true;
  }

  private probeEmpty(generation: number): void {
    api.conversation(this.id).then(
      (summary) => {
        if (generation !== this.generation || summary.running || summary.lastStatus !== undefined) return;
        this.emptyTimer = setTimeout(() => {
          if (this.opened || this.raw.items.length > 0) return;
          this.knownEmpty = true;
          this.flush();
        }, EMPTY_LOG_GRACE_MS);
      },
      (error: unknown) => {
        if (this.isMissing(generation, error) || generation !== this.generation || this.opened) return;
        this.emptyTimer = setTimeout(() => this.probeEmpty(generation), VERIFY_RETRY_MS);
      },
    );
  }

  private recover(generation: number): void {
    this.source = undefined;
    api.conversation(this.id).then(
      () => {
        if (generation !== this.generation) return;
        this.reconnectTimer = setTimeout(() => this.start(), RECONNECT_MS);
      },
      (error: unknown) => {
        if (this.isMissing(generation, error) || generation !== this.generation) return;
        this.reconnectTimer = setTimeout(() => this.start(), RECONNECT_MS);
      },
    );
  }

  private awaitAnswer(): void {
    clearTimeout(this.answerTimer);
    this.answerTimer = setTimeout(() => this.reopen(), this.patience);
  }

  private awaitQuiet(first: boolean): void {
    clearTimeout(this.quietTimer);
    if (this.announced) return;
    if (first) this.quietDeadline = Date.now() + OLD_SERVER_MAX_MS;
    this.quietTimer = setTimeout(() => this.finishReplay(), Math.max(0, Math.min(OLD_SERVER_QUIET_MS, this.quietDeadline - Date.now())));
  }

  private finishReplay(): void {
    clearTimeout(this.answerTimer);
    clearTimeout(this.quietTimer);
    this.complete = true;
    this.waiting = false;
    this.scheduleFlush();
  }

  private reopen(): void {
    if (this.source === undefined || this.source.readyState === EventSource.CLOSED) return;
    this.source.close();
    this.source = undefined;
    this.patience = Math.min(this.patience * 2, NO_ANSWER_MAX_MS);
    this.start();
  }

  stop(): void {
    this.generation++;
    this.source?.close();
    this.source = undefined;
    clearTimeout(this.flushTimer);
    clearTimeout(this.confirmTimer);
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.emptyTimer);
    clearTimeout(this.verifyRetryTimer);
    clearTimeout(this.lostTimer);
    clearTimeout(this.answerTimer);
    clearTimeout(this.quietTimer);
    this.lostTimer = undefined;
    this.flushTimer = undefined;
    this.confirmTimer = undefined;
    this.checkingRunId = undefined;
    this.waiting = false;
    this.patience = NO_ANSWER_MS;
    this.connection = "connecting";
    this.liveRunId = undefined;
    this.raw = withoutDrafts(this.raw);
    this.snapshot = this.compose();
  }

  private scheduleFlush(): void {
    this.flushTimer ??= setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, FLUSH_MS);
  }

  private compose(): ConversationSnapshot {
    const run = lastRun(this.raw);
    const dead = run?.status === "running" && run.runId === this.deadRunId;
    const loaded = this.complete || this.knownEmpty;
    return {
      id: this.id,
      timeline: !loaded ? EMPTY_TIMELINE : dead ? closeInterrupted(this.raw) : this.raw,
      connection: this.connection,
      loaded,
      missing: this.missing,
      waiting: this.waiting,
    };
  }

  private flush(): void {
    this.snapshot = this.compose();
    for (const listener of this.listeners) listener();
    this.verifyOpenRun();
  }

  // サーバーが次の返事の始まりを記録してから replying に変えるまでの間に読むことがあるので、間を空けて2回確かめる。
  private async confirmDead(generation: number, runId: string): Promise<void> {
    for (const last of [false, true]) {
      const summary = await api.conversation(this.id);
      if (generation !== this.generation) return;
      const current = lastRun(this.raw);
      if (current?.runId !== runId || current.status !== "running") return;
      if (summary.replying) {
        this.liveRunId = runId;
        return;
      }
      if (last) break;
      await new Promise<void>((resolve) => {
        this.confirmTimer = setTimeout(resolve, DEAD_CONFIRM_MS);
      });
    }
    this.deadRunId = runId;
    this.flush();
  }

  private verifyOpenRun(): void {
    const run = lastRun(this.raw);
    if (run?.status !== "running" || this.connection !== "open" || !this.complete) return;
    const { runId } = run;
    if (runId === this.liveRunId || runId === this.deadRunId || runId === this.checkingRunId) return;
    this.checkingRunId = runId;
    const generation = this.generation;
    this.confirmDead(generation, runId)
      .catch(() => {
        if (generation !== this.generation) return;
        clearTimeout(this.verifyRetryTimer);
        this.verifyRetryTimer = setTimeout(() => this.verifyOpenRun(), VERIFY_RETRY_MS);
      })
      .finally(() => {
        if (this.checkingRunId === runId) this.checkingRunId = undefined;
      });
  }
}

const DRAFT: ConversationSnapshot = { id: "", timeline: EMPTY_TIMELINE, connection: "open", loaded: true, missing: false, waiting: false };
const subscribeNothing = () => () => undefined;
const getDraft = () => DRAFT;

const kept = new Map<string, ConversationStore>();

// 離れた会話も残し、戻ったときは前の中身から続ける。
function storeOf(id: string): ConversationStore {
  const known = kept.get(id);
  const store = known && !known.getSnapshot().missing ? known : new ConversationStore(id);
  kept.delete(id);
  kept.set(id, store);
  if (kept.size > KEPT_CONVERSATIONS) kept.delete(kept.keys().next().value!);
  return store;
}

export function useConversation(id: string | undefined): ConversationSnapshot {
  const store = useMemo(() => (id === undefined ? undefined : storeOf(id)), [id]);
  useEffect(() => {
    if (!store) return;
    // 離れたページをブラウザが戻る操作のために残すと、EventSource の接続も残り、同じ宛先への上限（6本）を使い切る。
    const pause = () => store.stop();
    const resume = (event: PageTransitionEvent) => {
      if (event.persisted) store.start();
    };
    store.start();
    addEventListener("pagehide", pause);
    addEventListener("pageshow", resume);
    return () => {
      removeEventListener("pagehide", pause);
      removeEventListener("pageshow", resume);
      store.stop();
    };
  }, [store]);
  return useSyncExternalStore(store?.subscribe ?? subscribeNothing, store?.getSnapshot ?? getDraft);
}
