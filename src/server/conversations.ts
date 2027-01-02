import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Attached, ConversationSessions, ConversationSummary, Estimate, FileUpload, ImageUpload, JobSummary, LogEvent, RetryResponse, RunStatus, SendMessageResponse, StopScope } from "../shared/protocol.ts";
import type { Config } from "./config.ts";
import { blockedReason } from "../shared/shellblocks.ts";
import { ConversationStore, reasonOf, type ConversationRecord } from "./conversationstore.ts";
import { shellBlocks } from "./codeblocks.ts";
import { Crew } from "./crew.ts";
import { estimateOf, jobsOf, newestFirst, pastSleepsOf, samplesOf, titleOf, type Span } from "./display.ts";
import type { EventLog, EventLogs } from "./events.ts";
import { floorOf } from "./floor.ts";
import { keepImage, keepUploads } from "./images.ts";
import { checkFiles } from "./uploads.ts";
import type { RunListeners } from "./journal.ts";
import { keptOf } from "./kept.ts";
import { blockedBy, linkOf } from "./links.ts";
import type { BotRecord } from "./members.ts";
import { newsFrom, rebuild } from "./records.ts";
import { materialOf, MAX_TITLE_TRIES } from "./titles.ts";
import { work } from "./stalls.ts";

const NEW_TITLE = "新しい会話";
const MESSAGE_ID = /^[\w-]{1,64}$/;
const UNREADABLE_TITLE = "読み込めない会話";

// 会話の JSON が壊れたときに、画面の控えから分かる分を戻す。bot のセッションと担当は、控えに無いので戻せない。
function recordFrom(id: string, events: LogEvent[]): ConversationRecord {
  const now = new Date().toISOString();
  const bots = new Map<string, BotRecord>();
  let sessionId: string | undefined;
  let title: string | undefined;
  let lastStatus: RunStatus | undefined;
  for (const event of events) {
    if (event.kind === "run_started") sessionId = event.sessionId ?? sessionId;
    else if (event.kind === "user_queued" || event.kind === "user") title ??= titleOf(event.text.trim() || (event.files?.[0]?.name ?? ""));
    else if (event.kind === "run_finished") lastStatus = event.notice ? lastStatus : event.status;
    else if (event.kind === "job_started") bots.set(event.jobId, { id: event.jobId, bot: event.botId, title: event.description, parentId: event.parentJobId, startedAt: event.at, status: "aborted", made: [] });
    else if (event.kind === "job_finished" && bots.has(event.jobId)) bots.get(event.jobId)!.status = event.status;
  }
  return {
    id,
    title: title ?? NEW_TITLE,
    createdAt: events[0]?.at ?? now,
    updatedAt: events.at(-1)?.at ?? now,
    lastStatus,
    ...(sessionId === undefined ? {} : { sessionId, seen: { [sessionId]: { until: events.at(-1)!.at } } }),
    ...(bots.size > 0 ? { bots: [...bots.values()] } : {}),
    kept: keptOf(events),
  };
}

export class ConversationManager {
  readonly #store: ConversationStore;
  readonly #crews = new Map<string, Crew>();
  // 控えを確かめ終わった会話。控えが無く、記録も読めない会話は false になり、次に開いたときにもう一度試す。
  readonly #opened = new Map<string, Promise<boolean>>();
  readonly #releasing: Promise<void>[] = [];
  readonly #catching = new Map<string, Promise<void>>();
  readonly #naming = new Map<string, Promise<void>>();

  constructor(
    private readonly config: Config,
    logs: EventLogs,
    private readonly listeners: RunListeners = {},
  ) {
    this.#store = new ConversationStore(join(config.home, "conversations"), logs, recordFrom);
  }

  // CoS の返事か bot が、どれかの会話で動いている。
  busy(): boolean {
    // 更新の「止めて続きから」では、持ち主のコマンドは続けられないので待たない。
    const paused = floorOf(this.config).gate.pause.asked.aborted;
    return [...this.#crews.values()].some((crew) => crew.busy || (crew.commanding && !paused));
  }

  // 更新のために止めてあり、立て直した後に続きから動く bot。記憶の写しと worktree を片付けない。
  pausedBots(): Set<string> {
    const paused = this.#store.ids().flatMap((id) => {
      try {
        return (this.#store.read(id)?.bots ?? []).flatMap((bot) => (bot.paused ? [bot.id] : []));
      } catch {
        return [];
      }
    });
    return new Set(paused);
  }

  // 記録にだけ残った画像を、画面が読める場所へ戻す。
  readonly #keepImage = (mediaType: string, data: string) => keepImage(this.config.home, mediaType, data);

  log(id: string): EventLog {
    return work("conversation-load", () => this.#store.log(id));
  }

  #warming?: Promise<void>;

  // 控えの初回の読み込みは、全部の会話で百MBを超える。続けて読むと、混んだ Mac では何十秒も配信が待たされるので、1会話ずつ手を離す。
  warm(): Promise<void> {
    return (this.#warming ??= (async () => {
      for (const id of this.#store.ids()) {
        await new Promise<void>((next) => setTimeout(next, 0));
        try {
          this.log(id);
        } catch (error) {
          console.error(`会話 ${id} の控えを読めない: ${String(error)}`);
        }
      }
    })().catch((error: unknown) => {
      this.#warming = undefined;
      throw error;
    }));
  }

  create(): ConversationSummary {
    const now = new Date().toISOString();
    const record: ConversationRecord = {
      id: `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      title: NEW_TITLE,
      createdAt: now,
      updatedAt: now,
    };
    this.#store.write(record);
    return this.#summary(record);
  }

  get(id: string): ConversationSummary | undefined {
    const record = this.#store.read(id);
    return record ? this.#summary(record) : undefined;
  }

  // 読めない会話が1つあっても、ほかの会話は出す。読めない会話も、消えたように見せない。
  list(): ConversationSummary[] {
    return this.#store
      .ids()
      .flatMap((id) => {
        try {
          const head = this.#store.head(id);
          return head ? [this.#summary(head)] : [];
        } catch (error) {
          console.error(`会話 ${id} を読めない: ${String(error)}`);
          const at = this.#store.changedAt(id);
          return [this.#summary({ id, title: `${UNREADABLE_TITLE}（${reasonOf(error)}）`, createdAt: at, updatedAt: at })];
        }
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  // 全部の会話の記録から、この bot の所要時間の見込みを出す。読めない会話は、数えずに進む。
  estimate(botId: string, followUp: boolean): Estimate {
    const sleeps = this.#pastSleeps();
    const durations = this.#store.ids().flatMap((id) => {
      try {
        const events = this.log(id).read().flatMap((event) => (event.kind.startsWith("job_") ? [{ ...event }] : []));
        return samplesOf(events, sleeps).flatMap((sample) => (sample.botId === botId && sample.followUp === followUp ? [sample.ms] : []));
      } catch (error) {
        console.error(`会話 ${id} の控えを読めない: ${String(error)}`);
        return [];
      }
    });
    return estimateOf(durations);
  }

  // job_slept を残す前の記録に混ざったスリープ。集計のたびに読むので、置いても消しても立て直さずに効く。
  #pastSleeps(): Span[] {
    const file = join(this.config.home, "past-sleeps.json");
    try {
      const sleeps = pastSleepsOf(JSON.parse(readFileSync(file, "utf8")));
      if (sleeps) return sleeps;
      console.error(`${file} の形が違うので使わない`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`${file} を読めないので使わない: ${String(error)}`);
    }
    return [];
  }

  jobs(): JobSummary[] {
    const jobs = this.list().flatMap(({ id }) => {
      const crew = this.#crews.get(id);
      try {
        // 画面用の計算（display.ts）には写しを渡す。控えのイベントそのものを渡すと、そこでの書き換えが持ち主の文の扱いに届く。
        const events = this.#jobEvents(id).map((event) => ({ ...event }));
        return jobsOf(id, events, (jobId) => (crew?.isRunning(jobId) ? "running" : "aborted"));
      } catch (error) {
        console.error(`会話 ${id} の控えを読めない: ${String(error)}`);
        return [];
      }
    });
    return newestFirst(jobs);
  }

  readonly #kept = new Map<string, { revision: number; events: LogEvent[] }>();

  #jobEvents(id: string): LogEvent[] {
    const log = this.log(id);
    const known = this.#kept.get(id);
    if (known?.revision === log.revision) return known.events;
    const events = log.read().filter((event) => event.kind === "job_started" || event.kind === "job_finished" || event.kind === "job_resumed");
    this.#kept.set(id, { revision: log.revision, events });
    return events;
  }

  // 動いている間に送った文も受ける。渡すまでは待ちに入り、送った順に1回ずつ渡る。
  send(id: string, text: string, messageId: string = crypto.randomUUID(), uploads: ImageUpload[] = [], fileUploads: FileUpload[] = []): SendMessageResponse {
    const record = this.#store.read(id);
    if (!record) return { accepted: false, reason: "会話がありません" };
    if (!MESSAGE_ID.test(messageId)) return { accepted: false, reason: "messageId に使えない文字がある" };
    const trimmed = text.trim();
    if (trimmed === "" && uploads.length === 0 && fileUploads.length === 0) return { accepted: false, reason: "本文が空です" };
    if (this.#accepted(id, messageId)) return { accepted: true, messageId };
    let attached: Attached;
    // 書けないのに受けると、立て直しで文が消える。受けなければ、画面が文を入力欄に戻す。
    try {
      const files = checkFiles(this.config.home, fileUploads);
      if ("reason" in files) return { accepted: false, reason: files.reason };
      const kept = keepUploads(this.config.home, uploads);
      if ("reason" in kept) return { accepted: false, reason: kept.reason };
      attached = { images: kept.names, files: files.store() };
      if (record.title === NEW_TITLE) record.title = titleOf(trimmed || (attached.files?.[0]?.name ?? ""));
      this.#store.write({ ...record, updatedAt: new Date().toISOString() });
    } catch (error) {
      console.error(`会話 ${id} に文を受けられない: ${String(error)}`);
      return { accepted: false, reason: `サーバーがディスクに書けないので、受け付けていません（${reasonOf(error)}）` };
    }
    this.#crew(id).send(trimmed, messageId, attached);
    return { accepted: true, messageId };
  }

  // 外から届いた文を受ける。ターミナルで続けた分を先に会話へ足し、続きを始められないときは、待ちに入れずに理由を返す。
  async receive(id: string, text: string, messageId?: string, images?: ImageUpload[], files?: FileUpload[]): Promise<SendMessageResponse> {
    if (!this.#store.read(id)) return { accepted: false, reason: "会話がありません" };
    if (messageId !== undefined && this.#accepted(id, messageId)) return { accepted: true, messageId };
    await this.catchUp(id);
    const blocked = blockedBy(await (this.listeners.link ?? linkOf)(this.config.space, this.#store.read(id)?.sessionId));
    return blocked ? { accepted: false, reason: blocked } : this.send(id, text, messageId, images, files);
  }

  // 続きを始められないときは、文を受けるときと同じ理由で断る。
  async retry(id: string, seq: number): Promise<RetryResponse | { reason: string }> {
    if (!this.#store.read(id)) return { reason: "会話がありません" };
    await this.catchUp(id);
    const blocked = blockedBy(await (this.listeners.link ?? linkOf)(this.config.space, this.#store.read(id)?.sessionId));
    const reason = blocked ?? (await this.#crew(id).retry(seq));
    return reason === undefined ? { retried: true } : { reason };
  }

  // 受け付け済みの文の送り直しは、書けない間でも受け付けたと返す。違う返事をすると、持ち主が打ち直して2回動く。
  #accepted(id: string, messageId: string): boolean {
    return this.log(id)
      .read()
      .some((event) => (event.kind === "user_queued" || event.kind === "user") && event.messageId === messageId);
  }

  cancel(id: string, messageId: string): boolean {
    return this.#store.read(id) !== undefined && this.#crew(id).cancel(messageId);
  }

  stop(id: string, scope: StopScope): boolean {
    return this.#crews.get(id)?.stop(scope) ?? false;
  }

  stopBot(id: string, jobId: string): boolean {
    return this.#crews.get(id)?.stopBot(jobId) ?? false;
  }

  // 動かすのは、控えにある CoS の返事のコードブロックだけ。画面の中身とずれていれば動かさない。
  async runCommand(id: string, textSeq: number, offset: number, shown: string): Promise<{ commandId: string } | { reason: string }> {
    if (!this.#store.read(id) || !(await this.open(id))) return { reason: "会話がありません" };
    if (floorOf(this.config).gate.holding) return { reason: "サーバーの更新の直前なので、少し待ってから実行してください" };
    const [event] = this.log(id).read(textSeq - 1);
    if (event?.seq !== textSeq || event.kind !== "text" || event.jobId !== undefined) return { reason: "このコマンドは会話にありません。読み込み直してください" };
    const block = shellBlocks(event.text).find((each) => each.offset === offset);
    if (!block || block.code !== shown) return { reason: "画面と会話の保存データのコマンドが違います。読み込み直してください" };
    const blocked = blockedReason(block.code);
    if (blocked) return { reason: blocked.message };
    return this.#crew(id).runCommand(textSeq, offset, block.code);
  }

  stopCommand(id: string, commandId: string): boolean {
    return this.#crews.get(id)?.stopCommand(commandId) ?? false;
  }

  clearCommand(id: string, commandId: string): boolean {
    if (!this.#store.read(id)) return false;
    const known = this.log(id).read().some((event) => event.kind === "command_started" && event.commandId === commandId);
    return known && this.#crew(id).clearCommand(commandId);
  }

  async commandsSettled(id: string): Promise<void> {
    await this.#crews.get(id)?.commandsSettled();
  }

  damagedAt(id: string): string | undefined {
    return this.#store.head(id)?.damagedAt;
  }

  savedAt(id: string): string {
    return this.#store.changedAt(id);
  }

  isRunning(id: string, jobId: string): boolean {
    return this.#crews.get(id)?.isRunning(jobId) ?? false;
  }

  async settled(id: string): Promise<void> {
    await this.#crews.get(id)?.settled();
  }

  // 控えが使えることを確かめ、前のサーバーと一緒に止まった返事と bot を閉じ、残った担当を外し、待っている文があれば続きを始める。
  open(id: string): Promise<boolean> {
    const known = this.#opened.get(id);
    if (known) return known;
    const opening = this.#prepare(id)
      .then((ready) => {
        if (!ready) {
          this.#opened.delete(id);
          return false;
        }
        const crew = this.#crew(id);
        crew.recover();
        // 担当を外すのは GitHub との通信を待つので、画面を開くのを止めない。
        this.#releasing.push(crew.releaseLeftovers().catch((error) => console.error(`残った担当を外せなかった: ${String(error)}`)));
        return true;
      })
      // 失敗を覚えたままにすると、立て直すまで開けない。
      .catch((error: unknown) => {
        this.#opened.delete(id);
        throw error;
      });
    this.#opened.set(id, opening);
    return opening;
  }

  async recover(): Promise<void> {
    await this.warm();
    for (const { id } of this.list()) await this.open(id).catch((error) => console.error(`会話 ${id} を開けなかった: ${String(error)}`));
    await Promise.all(this.#releasing.splice(0));
  }

  async #prepare(id: string): Promise<boolean> {
    const record = this.#store.read(id);
    if (!record) return false;
    const log = this.log(id);
    // 知らせだけの控えは、まだ何も無いのと同じ。
    const empty = log.read().every((event) => event.kind === "run_finished");
    if (!log.damaged && !empty) {
      if (!record.kept) this.#store.save({ ...record, kept: keptOf(log.read()) });
      return true;
    }
    // セッションが無ければ、記録は無い。控えに読める行があるのに作り直すと、終わっていない返事の文が消える。
    if (record.sessionId === undefined && (!record.kept || !empty)) return this.#repair(id);
    let rebuilt: Awaited<ReturnType<typeof rebuild>>;
    try {
      rebuilt = await rebuild(this.config.space, record, this.#keepImage);
    } catch (error) {
      this.#store.warnOnce(id, `Claude Code の記録から画面を作り直せませんでした（${reasonOf(error)}）。表示が欠けていることがあります`, error);
      // 何も無い控えは、次に開いたときにもう一度作り直す。
      return !empty && this.#repair(id);
    }
    if (rebuilt === "unreadable") return false;
    if (rebuilt === "missing") return this.#repair(id);
    log.replace(rebuilt.events);
    this.#store.save({ ...this.#store.read(id)!, seen: rebuilt.seen });
    return true;
  }

  // 読める行だけで書き直す。壊れたファイルは名前を変えて残る。
  #repair(id: string): true {
    const log = this.log(id);
    if (log.damaged) {
      // 欠けた行は戻せないので、落としたことを残す。残さないと、立て直しの後に警告が消える。
      this.#store.save({ ...this.#store.read(id)!, damagedAt: new Date().toISOString() });
      log.replace(log.read().map(({ seq: _seq, at, ...body }) => ({ at, body })));
    }
    return true;
  }

  // ターミナルで続けた分を足す。返事の途中では、いまの返事が切れて見えるので足さない。
  catchUp(id: string): Promise<void> {
    const known = this.#catching.get(id);
    if (known) return known;
    // ターミナルの分を読めないことを、持ち主の文を受けない理由にしない。
    const catching = this.#catchUp(id)
      .catch((error: unknown) => this.#store.warnOnce(id, `ターミナルで続けた分を読み込めませんでした（${reasonOf(error)}）。この会話の画面には出ていないことがあります`, error))
      .finally(() => this.#catching.delete(id));
    this.#catching.set(id, catching);
    return catching;
  }

  async #catchUp(id: string): Promise<void> {
    if (!(await this.open(id))) return;
    const crew = this.#crew(id);
    if (crew.replying) return;
    const { events, seen } = await newsFrom(this.config.space, this.#store.read(id)!, this.#keepImage);
    if (Object.keys(seen).length === 0 || crew.replying) return;
    crew.adopt(events);
    const record = this.#store.read(id)!;
    this.#store.save({ ...record, seen: { ...record.seen, ...seen }, ...(events.length > 0 ? { updatedAt: new Date().toISOString() } : {}) });
  }

  async sessions(id: string): Promise<ConversationSessions | undefined> {
    const record = this.#store.read(id);
    if (!record) return undefined;
    const link = this.listeners.link ?? linkOf;
    const bots = (record.bots ?? []).filter((bot) => bot.sessionId !== undefined);
    const [entrance, ...jobs] = await Promise.all([link(this.config.space, record.sessionId), ...bots.map((bot) => link(this.config.space, bot.sessionId))]);
    return { entrance, jobs: Object.fromEntries(bots.map((bot, index) => [bot.id, jobs[index]!])) };
  }

  #crew(id: string): Crew {
    const known = this.#crews.get(id);
    if (known) return known;
    const crew = new Crew(id, this.config, {
      log: this.log(id),
      estimate: (botId, followUp) => this.estimate(botId, followUp),
      load: () => this.#store.read(id) ?? {},
      save: (patch) => {
        this.#store.save({ ...this.#store.read(id)!, ...patch, ...(patch.lastStatus ? { updatedAt: new Date().toISOString() } : {}) });
        // 返事が終わるたびに、題が要るかを見る。利用上限で止まった直後は呼ばない。
        if (patch.lastStatus && patch.lastStatus !== "usage_limit") this.#name(id);
      },
      ...this.listeners,
    });
    if (this.#crews.size === 0) {
      floorOf(this.config).gate.onRelease(() => {
        for (const each of this.#crews.values()) each.release();
      });
      floorOf(this.config).awake.onSleep((ms) => {
        for (const each of this.#crews.values()) each.slept(ms);
      });
    }
    this.#crews.set(id, crew);
    return crew;
  }

  // 題を作る。返事は待たせず、失敗しても今の題のままにする。
  #name(id: string): void {
    const make = this.listeners.title;
    if (!make || this.#naming.has(id) || floorOf(this.config).gate.holding) return;
    const naming = (async () => {
      const before = this.#store.read(id)?.naming;
      if (before?.done || (before?.tries ?? 0) >= MAX_TITLE_TRIES) return;
      const { material, asks } = materialOf(this.log(id).read());
      // 持ち主の文が増えていなければ、中身は変わっていないので呼ばない。
      if (asks <= (before?.asks ?? 0)) return;
      const title = await make(material).catch((error: unknown) => {
        console.error(`会話 ${id} の題を作れなかった: ${String(error)}`);
        return undefined;
      });
      const tries = (before?.tries ?? 0) + 1;
      this.#store.save({ ...this.#store.read(id)!, ...(title ? { title, naming: { tries, asks, done: true as const } } : { naming: { tries, asks } }) });
    })()
      .catch((error: unknown) => console.error(`会話 ${id} の題を残せなかった: ${String(error)}`))
      .finally(() => this.#naming.delete(id));
    this.#naming.set(id, naming);
  }

  // 作っている途中の題を待つ。
  async named(id: string): Promise<void> {
    await this.#naming.get(id);
  }

  #summary({ id, title, createdAt, updatedAt, lastStatus }: ConversationRecord): ConversationSummary {
    const crew = this.#crews.get(id);
    return { id, title, createdAt, updatedAt, lastStatus, running: crew?.running ?? false, replying: crew?.replying ?? false };
  }
}
