import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConversationSessions, ConversationSummary, ImageUpload, JobSummary, LimitInfo, LogEvent, RunStatus, StopScope } from "../shared/protocol.ts";
import type { runTurn } from "./claude.ts";
import type { Config } from "./config.ts";
import { Crew, type BotRecord, type CrewState } from "./crew.ts";
import { jobsOf, newestFirst, titleOf } from "./display.ts";
import { warn, type EventLog, type EventLogs } from "./events.ts";
import { floorOf } from "./floor.ts";
import { keepImage, keepUploads } from "./images.ts";
import { keptOf } from "./kept.ts";
import { blockedBy, linkOf } from "./links.ts";
import type { ModelChoices } from "./models.ts";
import { newsFrom, rebuild, type Seen } from "./records.ts";

type ConversationRecord = Omit<ConversationSummary, "running" | "replying"> & CrewState & { seen?: Seen; damagedAt?: string };

export type SendResult = { accepted: true; messageId: string } | { accepted: false; reason: string };

export type RunListeners = {
  onLimit?: (limit: LimitInfo, profile: string) => void;
  onLoaded?: (agents: string[]) => void;
  // 試験で Claude Code の代わりに入れる。
  turn?: typeof runTurn;
  link?: typeof linkOf;
  models?: ModelChoices;
};

const NEW_TITLE = "新しい会話";
const MESSAGE_ID = /^[\w-]{1,64}$/;
const UNREADABLE_TITLE = "読めない会話";

const reasonOf = (error: unknown) => (error as { code?: string }).code ?? String(error);

function recordIn(id: string, text: string): ConversationRecord | undefined {
  try {
    const value = JSON.parse(text) as Partial<ConversationRecord> | null;
    return value?.id === id && typeof value.title === "string" && typeof value.createdAt === "string" && typeof value.updatedAt === "string" ? (value as ConversationRecord) : undefined;
  } catch {
    return undefined;
  }
}

// 会話の JSON が壊れたときに、画面の控えから分かる分を戻す。bot のセッションと担当は、控えに無いので戻せない。
function recordFrom(id: string, events: LogEvent[]): ConversationRecord {
  const now = new Date().toISOString();
  const bots = new Map<string, BotRecord>();
  let sessionId: string | undefined;
  let title: string | undefined;
  let lastStatus: RunStatus | undefined;
  for (const event of events) {
    if (event.kind === "run_started") sessionId = event.sessionId ?? sessionId;
    else if (event.kind === "user_queued" || event.kind === "user") title ??= titleOf(event.text.trim());
    else if (event.kind === "run_finished") lastStatus = event.status;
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
  readonly #crews = new Map<string, Crew>();
  // 控えを確かめ終わった会話。控えが無く、記録も読めない会話は false になり、次に開いたときにもう一度試す。
  readonly #opened = new Map<string, Promise<boolean>>();
  readonly #releasing: Promise<void>[] = [];
  readonly #catching = new Map<string, Promise<void>>();
  // ディスクに書けなかった会話の JSON。書けるまで、ここが新しい。
  readonly #unsaved = new Map<string, ConversationRecord>();
  // 同じ失敗を、開くたびに知らせない。
  readonly #warned = new Set<string>();
  private readonly dir: string;

  constructor(
    private readonly config: Config,
    private readonly logs: EventLogs,
    private readonly listeners: RunListeners = {},
  ) {
    this.dir = join(config.home, "conversations");
    mkdirSync(this.dir, { recursive: true });
  }

  // CoS の返事か bot が、どれかの会話で動いている。
  busy(): boolean {
    return [...this.#crews.values()].some((crew) => crew.running);
  }

  // 記録にだけ残った画像を、画面が読める場所へ戻す。
  readonly #keepImage = (mediaType: string, data: string) => keepImage(this.config.home, mediaType, data);

  log(id: string): EventLog {
    return this.logs.open(join(this.dir, `${id}.jsonl`));
  }

  create(): ConversationSummary {
    const now = new Date().toISOString();
    const record: ConversationRecord = {
      id: `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      title: NEW_TITLE,
      createdAt: now,
      updatedAt: now,
    };
    this.write(record);
    return this.summary(record);
  }

  get(id: string): ConversationSummary | undefined {
    const record = this.read(id);
    return record ? this.summary(record) : undefined;
  }

  // 読めない会話が1つあっても、ほかの会話は出す。読めない会話も、消えたように見せない。
  list(): ConversationSummary[] {
    const files = readdirSync(this.dir).filter((file) => file.endsWith(".json"));
    return [...new Set([...files.map((file) => file.slice(0, -".json".length)), ...this.#unsaved.keys()])]
      .flatMap((id) => {
        try {
          const record = this.read(id);
          return record ? [this.summary(record)] : [];
        } catch (error) {
          console.error(`会話 ${id} を読めない: ${String(error)}`);
          const at = this.changedAt(id);
          return [this.summary({ id, title: `${UNREADABLE_TITLE}（${reasonOf(error)}）`, createdAt: at, updatedAt: at })];
        }
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  jobs(): JobSummary[] {
    const jobs = this.list().flatMap(({ id }) => {
      const crew = this.#crews.get(id);
      try {
        // 画面用の計算（display.ts）には写しを渡す。控えのイベントそのものを渡すと、そこでの書き換えが持ち主の文の扱いに届く。
        const events = this.log(id).read().flatMap((event) => (event.kind === "job_started" || event.kind === "job_finished" || event.kind === "job_resumed" ? [{ ...event }] : []));
        return jobsOf(id, events, (jobId) => (crew?.isRunning(jobId) ? "running" : "aborted"));
      } catch (error) {
        console.error(`会話 ${id} の控えを読めない: ${String(error)}`);
        return [];
      }
    });
    return newestFirst(jobs);
  }

  // 動いている間に送った文も受ける。渡すまでは待ちに入り、送った順に1回ずつ渡る。
  send(id: string, text: string, messageId: string = crypto.randomUUID(), uploads: ImageUpload[] = []): SendResult {
    const record = this.read(id);
    if (!record) return { accepted: false, reason: "会話が無い" };
    if (!MESSAGE_ID.test(messageId)) return { accepted: false, reason: "messageId に使えない文字がある" };
    const trimmed = text.trim();
    if (trimmed === "" && uploads.length === 0) return { accepted: false, reason: "本文が空" };
    if (this.accepted(id, messageId)) return { accepted: true, messageId };
    let kept: ReturnType<typeof keepUploads>;
    // 書けないのに受けると、立て直しで文が消える。受けなければ、画面が文を入力欄に戻す。
    try {
      kept = keepUploads(this.config.home, uploads);
      if ("reason" in kept) return { accepted: false, reason: kept.reason };
      if (record.title === NEW_TITLE) record.title = titleOf(trimmed);
      this.write({ ...record, updatedAt: new Date().toISOString() });
    } catch (error) {
      console.error(`会話 ${id} に文を受けられない: ${String(error)}`);
      return { accepted: false, reason: `サーバーがディスクに書けないので、受け付けていない（${reasonOf(error)}）` };
    }
    this.#crew(id).send(trimmed, messageId, kept.names);
    return { accepted: true, messageId };
  }

  // 外から届いた文を受ける。端末で続けた分を先に会話へ足し、続きを始められないときは、待ちに入れずに理由を返す。
  async receive(id: string, text: string, messageId?: string, images?: ImageUpload[]): Promise<SendResult> {
    if (!this.read(id)) return { accepted: false, reason: "会話が無い" };
    if (messageId !== undefined && this.accepted(id, messageId)) return { accepted: true, messageId };
    await this.catchUp(id);
    const blocked = blockedBy(await (this.listeners.link ?? linkOf)(this.config.space, this.read(id)?.sessionId));
    return blocked ? { accepted: false, reason: blocked } : this.send(id, text, messageId, images);
  }

  // 受け付け済みの文の送り直しは、書けない間でも受け付けたと返す。違う返事をすると、持ち主が打ち直して2回動く。
  private accepted(id: string, messageId: string): boolean {
    return this.log(id)
      .read()
      .some((event) => (event.kind === "user_queued" || event.kind === "user") && event.messageId === messageId);
  }

  cancel(id: string, messageId: string): boolean {
    return this.read(id) !== undefined && this.#crew(id).cancel(messageId);
  }

  stop(id: string, scope: StopScope): boolean {
    return this.#crews.get(id)?.stop(scope) ?? false;
  }

  stopBot(id: string, jobId: string): boolean {
    return this.#crews.get(id)?.stopBot(jobId) ?? false;
  }

  damagedAt(id: string): string | undefined {
    return this.read(id)?.damagedAt;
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
    for (const { id } of this.list()) await this.open(id).catch((error) => console.error(`会話 ${id} を開けなかった: ${String(error)}`));
    await Promise.all(this.#releasing.splice(0));
  }

  async #prepare(id: string): Promise<boolean> {
    const record = this.read(id);
    if (!record) return false;
    const log = this.log(id);
    // 知らせだけの控えは、まだ何も無いのと同じ。
    const empty = log.read().every((event) => event.kind === "run_finished");
    if (!log.damaged && !empty) {
      if (!record.kept) this.save({ ...record, kept: keptOf(log.read()) });
      return true;
    }
    // 読める行だけで書き直す。壊れたファイルは名前を変えて残る。
    const repair = () => {
      if (log.damaged) {
        // 欠けた行は戻せないので、落としたことを残す。残さないと、立て直しの後に警告が消える。
        this.save({ ...this.read(id)!, damagedAt: new Date().toISOString() });
        log.replace(log.read().map(({ seq: _seq, at, ...body }) => ({ at, body })));
      }
      return true;
    };
    // セッションが無ければ、記録は無い。控えに読める行があるのに作り直すと、終わっていない返事の文が消える。
    if (record.sessionId === undefined && (!record.kept || !empty)) return repair();
    let rebuilt: Awaited<ReturnType<typeof rebuild>>;
    try {
      rebuilt = await rebuild(this.config.space, record, this.#keepImage);
    } catch (error) {
      this.#warnOnce(id, `Claude Code の記録から画面を作り直せなかった（${reasonOf(error)}）。表示が欠けていることがある`, error);
      // 何も無い控えは、次に開いたときにもう一度作り直す。
      return !empty && repair();
    }
    if (rebuilt === "unreadable") return false;
    if (rebuilt === "missing") return repair();
    log.replace(rebuilt.events);
    this.save({ ...this.read(id)!, seen: rebuilt.seen });
    return true;
  }

  #warnOnce(id: string, detail: string, error?: unknown, key = detail): void {
    if (error !== undefined) console.error(`会話 ${id}: ${detail}: ${String(error)}`);
    if (this.#warned.has(`${id}:${key}`)) return;
    this.#warned.add(`${id}:${key}`);
    try {
      warn(this.log(id), detail);
    } catch (failure) {
      console.error(`会話 ${id} に知らせを足せない: ${String(failure)}`);
    }
  }

  // 端末で続けた分を足す。返事の途中では、いまの返事が切れて見えるので足さない。
  catchUp(id: string): Promise<void> {
    const known = this.#catching.get(id);
    if (known) return known;
    // 端末の分を読めないことを、持ち主の文を受けない理由にしない。
    const catching = this.#catchUp(id)
      .catch((error: unknown) => this.#warnOnce(id, `端末で続けた分を読めなかった（${reasonOf(error)}）。この会話の画面には出ていないことがある`, error))
      .finally(() => this.#catching.delete(id));
    this.#catching.set(id, catching);
    return catching;
  }

  async #catchUp(id: string): Promise<void> {
    if (!(await this.open(id))) return;
    const crew = this.#crew(id);
    if (crew.replying) return;
    const { events, seen } = await newsFrom(this.config.space, this.read(id)!, this.#keepImage);
    if (Object.keys(seen).length === 0 || crew.replying) return;
    crew.adopt(events);
    const record = this.read(id)!;
    this.save({ ...record, seen: { ...record.seen, ...seen }, ...(events.length > 0 ? { updatedAt: new Date().toISOString() } : {}) });
  }

  async sessions(id: string): Promise<ConversationSessions | undefined> {
    const record = this.read(id);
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
      load: () => this.read(id) ?? {},
      save: (patch) => this.save({ ...this.read(id)!, ...patch, ...(patch.lastStatus ? { updatedAt: new Date().toISOString() } : {}) }),
      ...this.listeners,
    });
    if (this.#crews.size === 0) {
      floorOf(this.config).gate.onRelease(() => {
        for (const each of this.#crews.values()) each.release();
      });
    }
    this.#crews.set(id, crew);
    return crew;
  }

  private path(id: string): string {
    return join(this.dir, `${id}.json`);
  }

  private changedAt(id: string): string {
    try {
      return statSync(this.path(id)).mtime.toISOString();
    } catch {
      return new Date(0).toISOString();
    }
  }

  private read(id: string): ConversationRecord | undefined {
    const unsaved = this.#unsaved.get(id);
    if (unsaved) return structuredClone(unsaved);
    const path = this.path(id);
    if (!existsSync(path)) return undefined;
    // 開けないこと（権限など）は投げる。中身が壊れているときだけ作り直す。
    return recordIn(id, readFileSync(path, "utf8")) ?? this.restore(id);
  }

  private restore(id: string): ConversationRecord {
    let events: LogEvent[] = [];
    try {
      events = this.log(id).read();
    } catch (error) {
      console.error(`会話 ${id} の控えも読めない: ${String(error)}`);
    }
    const record = recordFrom(id, events);
    const kept = `${this.path(id)}.damaged-${Date.now()}`;
    // 新しい JSON が書けるまで、元はどかさない。どかしてから書けないと、立て直した後に会話が一覧から消える。
    // コピーではなくリンクなのは、ディスクがいっぱいでも残せるようにするため。
    linkSync(this.path(id), kept);
    this.save(record);
    this.#warnOnce(id, `会話の控え（${id}.json）が壊れていたので、画面の控えから作り直した。bot の続きと、残っていた issue の担当は引き継げない。壊れたファイルは ${kept} に残した`);
    return record;
  }

  // 書きかけを残さないよう、別の名前に書いてから替える。
  private write(record: ConversationRecord): void {
    const path = this.path(record.id);
    writeFileSync(`${path}.new`, JSON.stringify(record, null, 2));
    renameSync(`${path}.new`, path);
    this.#unsaved.delete(record.id);
    // 次に書けなくなったら、もう一度知らせる。
    this.#warned.delete(`${record.id}:unsaved`);
  }

  // 返事や bot の途中の書き込みは、失敗しても投げない。投げると、終わりが書けないまま止まる。
  private save(record: ConversationRecord): void {
    try {
      this.write(record);
    } catch (error) {
      this.#unsaved.set(record.id, structuredClone(record));
      this.#warnOnce(record.id, `会話の控えをディスクに書けなかった（${reasonOf(error)}）。空きや権限を直すまでにサーバーを止めると、続きを頼めなくなることがある`, error, "unsaved");
    }
  }

  private summary({ id, title, createdAt, updatedAt, lastStatus }: ConversationRecord): ConversationSummary {
    const crew = this.#crews.get(id);
    return { id, title, createdAt, updatedAt, lastStatus, running: crew?.running ?? false, replying: crew?.replying ?? false };
  }
}
