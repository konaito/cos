import { DRAFTS, PING, REPLAY_ENDED, REPLAY_STARTED, type Draft, type StreamEvent } from "../../shared/protocol.ts";
import { api, ApiError } from "../lib/api.ts";
import { lastRun } from "./queries.ts";
import { applyEvent, closeInterrupted, EMPTY_TIMELINE, withDrafts, withoutDrafts, type Timeline } from "./timeline.ts";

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
// 1つの要求だけが何秒も返らないことがある（2026-12-28に中継を挟んだ経路で、5.9KBの一覧が8秒返らない間に、別の要求は0.3秒で返った）。
// 返事の無い接続は捨ててつなぎ直す。遅いだけの経路を混ませないよう、待つ時間は倍に伸ばす。
const NO_ANSWER_MS = 8000;
const NO_ANSWER_MAX_MS = 64_000;
// 過去の分の終わりを知らせない古いサーバーでは、届くのが途切れたら終わりとみなす。流れ続けるときは上限で切る。
const OLD_SERVER_QUIET_MS = 500;
const OLD_SERVER_MAX_MS = 3000;
// 接続は、閉じずに何も流れなくなることがある。サーバーが知らせた間隔のこの倍数だけ何も届かなければ、切れたとみなす。
const SILENT_BEATS = 2.5;
// 画面や回線が戻ったときは、知らせを1回逃していればつなぎ直す。
const STALE_BEATS = 1.5;
const SILENT_MAX_MS = 64_000;
// この長さ黙らずに続いた接続の後は、待つ時間を元に戻す。
const HEALTHY_MS = 60_000;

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
  // いまの接続のサーバーが知らせた間隔。知らせないサーバーでは 0 のままで、黙っていても切れたとみなさない。
  private beatMs = 0;
  private beatSince = 0;
  private heardAt = 0;
  private silences = 0;
  private silenceTimer?: ReturnType<typeof setTimeout>;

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
    this.beatMs = 0;
    this.watchReturn(true);
    this.waiting = true;
    this.awaitAnswer();
    this.flush();
    // 捨てた接続から遅れて届く知らせは使わない。
    const current =
      <E>(handle: (event: E) => void) =>
      (event: E) => {
        if (generation === this.generation) handle(event);
      };
    source.onopen = current(() => this.handleOpen());
    source.addEventListener(REPLAY_STARTED, current(() => this.expectReplayEnd()));
    source.addEventListener(REPLAY_ENDED, current(() => this.finishReplay()));
    source.addEventListener("reset", current(() => this.startOver()));
    source.addEventListener(PING, current((message?: MessageEvent<string>) => this.beat(Number(message?.data))));
    source.addEventListener(DRAFTS, current((message: MessageEvent<string>) => this.receiveDrafts(message)));
    source.onmessage = current((message: MessageEvent<string>) => this.receive(message));
    source.onerror = current(() => {
      // ブラウザのつなぎ直しが返事の無いまま残ることがあるので、見張りは掛け直して続ける。
      if (this.beatMs > 0) this.watchSilence();
      this.beatMs = 0;
      this.noticeLoss();
      if (source.readyState === EventSource.CLOSED) this.recover(generation);
    });
    if (!this.opened) this.probeEmpty(generation);
  }

  private handleOpen(): void {
    clearTimeout(this.lostTimer);
    this.lostTimer = undefined;
    this.patience = NO_ANSWER_MS;
    this.announced = false;
    if (this.waiting) this.awaitQuiet(true);
    this.connection = "open";
    this.opened = true;
    this.liveRunId = undefined;
    this.scheduleFlush();
  }

  private expectReplayEnd(): void {
    this.announced = true;
    clearTimeout(this.quietTimer);
  }

  // サーバーが始めから流し直すとき。控えが作り直されたり欠けたりしていると、前に持っていた分と番号が合わない。
  private startOver(): void {
    this.complete = false;
    this.waiting = true;
    this.awaitAnswer();
    this.awaitQuiet(true);
    this.raw = EMPTY_TIMELINE;
    this.cursor = "0";
    this.liveRunId = undefined;
    this.deadRunId = undefined;
    this.scheduleFlush();
  }

  private beat(everyMs: number): void {
    if (!(everyMs > 0)) return;
    if (this.beatMs === 0) this.beatSince = Date.now();
    else if (Date.now() - this.beatSince >= HEALTHY_MS) this.silences = 0;
    this.beatMs = everyMs;
    this.hear();
  }

  private hear(): void {
    this.heardAt = Date.now();
    clearTimeout(this.silenceTimer);
    // 過去の分を読んでいる間は、返事を待つ側のタイマーが見張る。
    if (this.beatMs > 0 && !this.waiting) this.watchSilence();
  }

  private watchSilence(): void {
    clearTimeout(this.silenceTimer);
    const limit = Math.min(this.beatMs * SILENT_BEATS * 2 ** this.silences, SILENT_MAX_MS);
    this.silenceTimer = setTimeout(() => {
      this.silences++;
      this.resume();
    }, limit);
  }

  private resume(): void {
    if (!this.source || this.source.readyState === EventSource.CLOSED) return;
    clearTimeout(this.silenceTimer);
    this.noticeLoss();
    this.source.close();
    this.source = undefined;
    this.start();
  }

  // 画面の消灯やタブの裏回りの間はタイマーが止まるので、戻ったときに、最後に届いた時刻で確かめる。
  private onVisible = (): void => {
    if (document.visibilityState === "visible" && this.beatMs > 0 && Date.now() - this.heardAt > this.beatMs * STALE_BEATS) this.resume();
  };

  private onOnline = (): void => {
    if (this.beatMs > 0 && Date.now() - this.heardAt > this.beatMs * STALE_BEATS) this.resume();
  };

  private watchReturn(on: boolean): void {
    if (typeof document === "undefined") return;
    if (on) {
      document.addEventListener("visibilitychange", this.onVisible);
      addEventListener("online", this.onOnline);
    } else {
      document.removeEventListener("visibilitychange", this.onVisible);
      removeEventListener("online", this.onOnline);
    }
  }

  private receiveDrafts({ data }: MessageEvent<string>): void {
    this.hear();
    this.raw = withDrafts(this.raw, JSON.parse(data) as Draft[]);
    this.scheduleFlush();
  }

  private receive({ data, lastEventId }: MessageEvent<string>): void {
    this.hear();
    if (lastEventId !== "") this.cursor = lastEventId;
    if (this.waiting) {
      this.awaitAnswer();
      this.awaitQuiet(false);
    }
    const next = applyEvent(this.raw, JSON.parse(data) as StreamEvent);
    if (next === this.raw) return;
    this.raw = next;
    this.scheduleFlush();
  }

  private noticeLoss(): void {
    // 切れている間の書きかけは届かないので、前の分に後をつながない。
    const settled = withoutDrafts(this.raw);
    if (settled !== this.raw) {
      this.raw = settled;
      this.scheduleFlush();
    }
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
    const later = () => {
      if (generation === this.generation) this.reconnectTimer = setTimeout(() => this.start(), RECONNECT_MS);
    };
    // この確認に返事が無いままだと、つなぎ直しが始まらない。
    const check = new AbortController();
    const giveUp = setTimeout(() => check.abort(), NO_ANSWER_MS);
    api
      .conversation(this.id, check.signal)
      .then(later, (error: unknown) => {
        if (!this.isMissing(generation, error)) later();
      })
      .finally(() => clearTimeout(giveUp));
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
    this.hear();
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
    this.watchReturn(false);
    clearTimeout(this.silenceTimer);
    this.beatMs = 0;
    this.silences = 0;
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
