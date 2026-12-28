import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { StreamEvent } from "../../shared/protocol.ts";
import { api, ApiError } from "../lib/api.ts";
import { applyEvent, closeInterrupted, EMPTY_TIMELINE, lastRun, type Timeline } from "./timeline.ts";

export type Connection = "connecting" | "open" | "lost";

export type ConversationSnapshot = {
  id: string;
  timeline: Timeline;
  connection: Connection;
  loaded: boolean;
  missing: boolean;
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

  constructor(readonly id: string) {
    this.snapshot = { id, timeline: EMPTY_TIMELINE, connection: "connecting", loaded: false, missing: false };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): ConversationSnapshot => this.snapshot;

  start(): void {
    if (this.source) return;
    const generation = ++this.generation;
    const source = new EventSource(api.eventsUrl(this.id));
    this.source = source;
    source.onopen = () => {
      if (generation !== this.generation) return;
      clearTimeout(this.lostTimer);
      this.lostTimer = undefined;
      this.connection = "open";
      this.opened = true;
      this.liveRunId = undefined;
      this.scheduleFlush();
    };
    // サーバーが始めから流し直すとき。控えが作り直されたり欠けたりしていると、前に持っていた分と番号が合わない。
    source.addEventListener("reset", () => {
      if (generation !== this.generation) return;
      this.raw = EMPTY_TIMELINE;
      this.liveRunId = undefined;
      this.deadRunId = undefined;
      this.scheduleFlush();
    });
    source.onmessage = (message) => {
      if (generation !== this.generation) return;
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
    this.lostTimer = undefined;
    this.flushTimer = undefined;
    this.confirmTimer = undefined;
    this.checkingRunId = undefined;
  }

  private scheduleFlush(): void {
    this.flushTimer ??= setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, FLUSH_MS);
  }

  private flush(): void {
    const run = lastRun(this.raw);
    const dead = run?.status === "running" && run.runId === this.deadRunId;
    this.snapshot = {
      id: this.id,
      timeline: dead ? closeInterrupted(this.raw) : this.raw,
      connection: this.connection,
      loaded: this.opened || this.knownEmpty,
      missing: this.missing,
    };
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
    if (run?.status !== "running" || this.connection !== "open") return;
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

const DRAFT: ConversationSnapshot = { id: "", timeline: EMPTY_TIMELINE, connection: "open", loaded: true, missing: false };
const subscribeNothing = () => () => undefined;
const getDraft = () => DRAFT;

export function useConversation(id: string | undefined): ConversationSnapshot {
  const store = useMemo(() => (id === undefined ? undefined : new ConversationStore(id)), [id]);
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
