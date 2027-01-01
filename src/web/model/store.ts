import { BEAT, DRAFTS, PING, REPLAY_ENDED, REPLAY_STARTED, type Draft, type StreamEvent } from "../../shared/protocol.ts";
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
// 切れたと画面に出すのは、知らせの間隔が短くても、これより早くしない。サーバーの短い停止で表示を変えないため。
const SILENT_MIN_MS = 7500;
// この回数ぶんの知らせが届かなければ、今の接続を残したまま、別の接続で確かめる。
const DOUBT_BEATS = 2;
// HTTP/1.1 で同じ宛先に張れる6本は全部のタブで分け合うので、足す接続は見えているタブだけが持つ。
// ブラウザは、黙った後の要求を、一緒に黙った待機中の接続に乗せることがある。一緒に黙る接続は何本かあるので、最初の3回は返事を待ち切らずに捨てて張り直す。
const PROBE_LIFETIMES_MS = [300, 300, 300, 1000, 2000, 3000];
const PROBE_LONG_LIFETIME_MS = 15_000;
const PROBE_QUICK_TRIES = 40;
// 隠れたタブは、切れたとみなした後だけ、握る時間と同じだけ間を空けて1本ずつ試す。
const HIDDEN_PROBE_MS = 2000;
const HIDDEN_PROBE_MAX_MS = 8000;
// 画面や回線が戻ったときは、知らせを1回逃していれば確かめる。続けて戻っても、この間隔より詰めて足さない。
const STALE_BEATS = 1.5;
const RETURN_GAP_MS = 1000;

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
  private heardAt = 0;
  private silenceTimer?: ReturnType<typeof setTimeout>;
  private doubtTimer?: ReturnType<typeof setTimeout>;
  // いまの接続とは別に、返事を待っている接続。最初に返事をした物へ移る。
  // quick は短く見切って張り直し、patient は返事の遅い経路のために長く待つ。
  private quick?: EventSource;
  private patient?: EventSource;
  private patientAt = 0;
  private patientMs = NO_ANSWER_MS;
  private probed = 0;
  private probeTimer?: ReturnType<typeof setTimeout>;
  private returnedAt = 0;
  // 移る前の接続で受けた書きかけが残っている。移った先が全文を送るまで消さず、画面をちらつかせない。
  private draftsStale = false;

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
    this.generation++;
    this.stopProbing();
    this.unwatchSilence();
    this.beatMs = 0;
    this.draftsStale = false;
    this.watchReturn(true);
    this.source = this.connect();
    this.waiting = true;
    this.awaitAnswer();
    this.flush();
    if (!this.opened) this.probeEmpty(this.generation);
  }

  private connect(): EventSource {
    const source = new EventSource(api.eventsUrl(this.id, this.cursor));
    // 捨てた接続と、まだ移っていない接続の知らせは使わない。
    const current =
      <E>(handle: (event: E) => void) =>
      (event: E) => {
        if (source === this.source) handle(event);
      };
    source.onopen = () => {
      if (this.isProbe(source)) this.adopt(source);
      if (source === this.source) this.handleOpen();
    };
    source.addEventListener(REPLAY_STARTED, current(() => this.expectReplayEnd()));
    source.addEventListener(REPLAY_ENDED, current(() => this.finishReplay()));
    source.addEventListener("reset", current(() => this.startOver()));
    for (const kind of [PING, BEAT]) source.addEventListener(kind, current((message?: MessageEvent<string>) => this.beat(Number(message?.data))));
    source.addEventListener(DRAFTS, current((message: MessageEvent<string>) => this.receiveDrafts(message)));
    source.onmessage = current((message: MessageEvent<string>) => this.receive(message));
    source.onerror = () => {
      if (source === this.source) this.handleError(source);
      else if (source.readyState === EventSource.CLOSED) this.probeRefused(source);
    };
    return source;
  }

  private handleError(source: EventSource): void {
    // ブラウザのつなぎ直しが返事の無いまま残ることがあるので、見張りは掛け直して続ける。
    if (this.beatMs > 0) this.watchSilence();
    this.beatMs = 0;
    this.noticeLoss();
    if (source.readyState === EventSource.CLOSED) this.recover(this.generation);
  }

  private isProbe(source: EventSource): boolean {
    return source === this.quick || source === this.patient;
  }

  private forgetProbe(source: EventSource): void {
    if (source === this.quick) this.quick = undefined;
    if (source === this.patient) this.patient = undefined;
  }

  private adopt(source: EventSource): void {
    this.forgetProbe(source);
    this.stopProbing();
    this.unwatchSilence();
    clearTimeout(this.reconnectTimer);
    this.generation++;
    this.source?.close();
    this.source = source;
    this.beatMs = 0;
    this.draftsStale = true;
    // 開いた直後に黙ると知らせの間隔が分からないままになるので、最初の知らせまでもここで見張る。
    this.silenceTimer = setTimeout(() => this.drop(), SILENT_MIN_MS);
  }

  private probeRefused(source: EventSource): void {
    if (!this.isProbe(source)) return;
    source.close();
    this.forgetProbe(source);
    if (!this.source) this.recover(this.generation);
  }

  private startProbing(): void {
    if (this.probeTimer !== undefined) return;
    this.probed = 0;
    this.patientMs = NO_ANSWER_MS;
    this.probe();
  }

  private get hidden(): boolean {
    return typeof document !== "undefined" && document.visibilityState === "hidden";
  }

  private probe(): void {
    const held = this.quick;
    held?.close();
    this.quick = undefined;
    if (this.hidden) {
      this.patient?.close();
      this.patient = undefined;
      if (this.source) {
        this.probeTimer = undefined;
        return;
      }
      if (!held) this.quick = this.connect();
      const wait = Math.min(HIDDEN_PROBE_MS * 2 ** Math.floor(this.probed++ / 2), HIDDEN_PROBE_MAX_MS);
      this.probeTimer = setTimeout(() => this.probe(), wait);
      return;
    }
    if (!this.source && this.probed > 0) this.renewPatient();
    this.quick = this.connect();
    const wait = this.probed < PROBE_QUICK_TRIES ? PROBE_LIFETIMES_MS[Math.min(this.probed, PROBE_LIFETIMES_MS.length - 1)]! : PROBE_LONG_LIFETIME_MS;
    this.probed++;
    this.probeTimer = setTimeout(() => this.probe(), wait);
  }

  private renewPatient(): void {
    if (this.patient) {
      if (Date.now() - this.patientAt < this.patientMs) return;
      this.patient.close();
      this.patientMs = Math.min(this.patientMs * 2, NO_ANSWER_MAX_MS);
    }
    this.patient = this.connect();
    this.patientAt = Date.now();
  }

  private stopProbing(): void {
    clearTimeout(this.probeTimer);
    this.probeTimer = undefined;
    this.quick?.close();
    this.patient?.close();
    this.quick = undefined;
    this.patient = undefined;
  }

  private handleOpen(): void {
    clearTimeout(this.lostTimer);
    this.lostTimer = undefined;
    this.patience = NO_ANSWER_MS;
    if (this.waiting) this.awaitAnswer();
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
    // 新しいサーバーは、古い画面向けの長い間隔の知らせと、短い間隔の知らせの両方を送る。
    this.beatMs = this.beatMs > 0 ? Math.min(this.beatMs, everyMs) : everyMs;
    this.hear();
  }

  private hear(): void {
    this.heardAt = Date.now();
    this.stopProbing();
    this.unwatchSilence();
    // 過去の分を読んでいる間は、返事を待つ側のタイマーが見張る。
    if (this.beatMs > 0 && !this.waiting) this.watchSilence();
  }

  private watchSilence(): void {
    this.unwatchSilence();
    this.doubtTimer = setTimeout(() => {
      if (!this.hidden) this.startProbing();
    }, this.beatMs * DOUBT_BEATS);
    this.silenceTimer = setTimeout(() => this.drop(), Math.max(SILENT_MIN_MS, this.beatMs * SILENT_BEATS));
  }

  private unwatchSilence(): void {
    clearTimeout(this.doubtTimer);
    clearTimeout(this.silenceTimer);
  }

  private drop(): void {
    if (!this.source || this.source.readyState === EventSource.CLOSED) return;
    this.unwatchSilence();
    this.noticeLoss();
    this.generation++;
    this.source.close();
    this.source = undefined;
    this.beatMs = 0;
    this.startProbing();
  }

  // 画面の消灯やタブの裏回りの間はタイマーが止まり、つなぎ直しの待ちは長く伸びるので、戻ったときに確かめる。
  private onVisible = (): void => {
    if (document.visibilityState === "visible") this.comeBack();
  };

  private onOnline = (): void => this.comeBack();

  private comeBack(): void {
    const fresh = this.beatMs === 0 || Date.now() - this.heardAt <= this.beatMs * STALE_BEATS;
    if (this.missing || (this.source?.readyState === 1 && fresh)) return;
    if (Date.now() - this.returnedAt < RETURN_GAP_MS) return;
    this.returnedAt = Date.now();
    this.stopProbing();
    this.startProbing();
  }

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
    this.draftsStale = false;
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
    this.stopProbing();
    this.unwatchSilence();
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
    this.stopProbing();
    this.unwatchSilence();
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
    if (this.draftsStale) {
      this.draftsStale = false;
      this.raw = withoutDrafts(this.raw);
    }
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
    this.stopProbing();
    this.unwatchSilence();
    this.beatMs = 0;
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
