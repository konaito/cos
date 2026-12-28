import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConversationSessions, ConversationSummary, ImageUpload, JobSummary, LimitInfo, StopScope } from "../shared/protocol.ts";
import type { runTurn } from "./claude.ts";
import type { Config } from "./config.ts";
import { Crew, type CrewState } from "./crew.ts";
import type { EventLog, EventLogs } from "./events.ts";
import { keepImage, keepUploads } from "./images.ts";
import { keptOf } from "./kept.ts";
import { blockedBy, linkOf } from "./links.ts";
import type { ModelChoices } from "./models.ts";
import { newsFrom, rebuild, type Seen } from "./records.ts";

type ConversationRecord = Omit<ConversationSummary, "running" | "replying"> & CrewState & { seen?: Seen };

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

export class ConversationManager {
  readonly #crews = new Map<string, Crew>();
  // 控えを確かめ終わった会話。控えが無く、記録も読めない会話は false になり、次に開いたときにもう一度試す。
  readonly #opened = new Map<string, Promise<boolean>>();
  readonly #releasing: Promise<void>[] = [];
  readonly #catching = new Map<string, Promise<void>>();
  private readonly dir: string;

  constructor(
    private readonly config: Config,
    private readonly logs: EventLogs,
    private readonly listeners: RunListeners = {},
  ) {
    this.dir = join(config.home, "conversations");
    mkdirSync(this.dir, { recursive: true });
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
    this.save(record);
    return this.summary(record);
  }

  get(id: string): ConversationSummary | undefined {
    const record = this.read(id);
    return record ? this.summary(record) : undefined;
  }

  list(): ConversationSummary[] {
    return readdirSync(this.dir)
      .filter((file) => file.endsWith(".json"))
      .map((file) => this.summary(JSON.parse(readFileSync(join(this.dir, file), "utf8")) as ConversationRecord))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  jobs(): JobSummary[] {
    const jobs = new Map<string, JobSummary>();
    for (const conversation of this.list()) {
      const crew = this.#crews.get(conversation.id);
      const unfinished = (jobId: string) => (crew?.isRunning(jobId) ? "running" : "aborted");
      for (const event of this.log(conversation.id).read()) {
        if (event.kind === "job_started") {
          jobs.set(`${conversation.id}/${event.jobId}`, {
            jobId: event.jobId,
            botId: event.botId,
            conversationId: conversation.id,
            description: event.description,
            prompt: event.prompt,
            status: unfinished(event.jobId),
            reply: "",
            startedAt: event.at,
          });
        } else if (event.kind === "job_finished" || event.kind === "job_resumed") {
          const job = jobs.get(`${conversation.id}/${event.jobId}`);
          if (!job) continue;
          if (event.kind === "job_finished") Object.assign(job, { status: event.status, reply: event.reply, endedAt: event.at });
          else Object.assign(job, { status: unfinished(event.jobId), reply: "", endedAt: undefined });
        }
      }
    }
    return [...jobs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  // 動いている間に送った文も受ける。渡すまでは待ちに入り、送った順に1回ずつ渡る。
  send(id: string, text: string, messageId: string = crypto.randomUUID(), uploads: ImageUpload[] = []): SendResult {
    const record = this.read(id);
    if (!record) return { accepted: false, reason: "会話が無い" };
    if (!MESSAGE_ID.test(messageId)) return { accepted: false, reason: "messageId に使えない文字がある" };
    const trimmed = text.trim();
    if (trimmed === "" && uploads.length === 0) return { accepted: false, reason: "本文が空" };
    const kept = keepUploads(this.config.home, uploads);
    if ("reason" in kept) return { accepted: false, reason: kept.reason };
    if (record.title === NEW_TITLE) record.title = trimmed.replace(/\s+/g, " ").slice(0, 40) || "画像";
    this.save({ ...record, updatedAt: new Date().toISOString() });
    this.#crew(id).send(trimmed, messageId, kept.names);
    return { accepted: true, messageId };
  }

  // 外から届いた文を受ける。端末で続けた分を先に会話へ足し、続きを始められないときは、待ちに入れずに理由を返す。
  async receive(id: string, text: string, messageId?: string, images?: ImageUpload[]): Promise<SendResult> {
    if (!this.read(id)) return { accepted: false, reason: "会話が無い" };
    await this.catchUp(id);
    const blocked = blockedBy(await (this.listeners.link ?? linkOf)(this.config.space, this.read(id)?.sessionId));
    return blocked ? { accepted: false, reason: blocked } : this.send(id, text, messageId, images);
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

  async settled(id: string): Promise<void> {
    await this.#crews.get(id)?.settled();
  }

  // 控えが使えることを確かめ、前のサーバーと一緒に止まった返事と bot を閉じ、残った担当を外し、待っている文があれば続きを始める。
  open(id: string): Promise<boolean> {
    const known = this.#opened.get(id);
    if (known) return known;
    const opening = this.#prepare(id).then((ready) => {
      if (!ready) {
        this.#opened.delete(id);
        return false;
      }
      const crew = this.#crew(id);
      crew.recover();
      // 担当を外すのは GitHub との通信を待つので、画面を開くのを止めない。
      this.#releasing.push(crew.releaseLeftovers().catch((error) => console.error(`残った担当を外せなかった: ${String(error)}`)));
      return true;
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
    const empty = log.read().length === 0;
    if (!log.damaged && !empty) {
      if (!record.kept) this.save({ ...record, kept: keptOf(log.read()) });
      return true;
    }
    if (record.sessionId === undefined && !record.kept) return true;
    const rebuilt = await rebuild(this.config.space, record, this.#keepImage);
    if (rebuilt === "unreadable") return false;
    if (rebuilt === "missing") {
      if (log.damaged) log.replace(log.read().map(({ seq: _seq, at, ...body }) => ({ at, body })));
      return true;
    }
    log.replace(rebuilt.events);
    this.save({ ...this.read(id)!, seen: rebuilt.seen });
    return true;
  }

  // 端末で続けた分を足す。返事の途中では、いまの返事が切れて見えるので足さない。
  catchUp(id: string): Promise<void> {
    const known = this.#catching.get(id);
    if (known) return known;
    const catching = this.#catchUp(id).finally(() => this.#catching.delete(id));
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
    this.#crews.set(id, crew);
    return crew;
  }

  private read(id: string): ConversationRecord | undefined {
    const path = join(this.dir, `${id}.json`);
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as ConversationRecord) : undefined;
  }

  private save(record: ConversationRecord): void {
    writeFileSync(join(this.dir, `${record.id}.json`), JSON.stringify(record, null, 2));
  }

  private summary({ id, title, createdAt, updatedAt, lastStatus }: ConversationRecord): ConversationSummary {
    const crew = this.#crews.get(id);
    return { id, title, createdAt, updatedAt, lastStatus, running: crew?.running ?? false, replying: crew?.replying ?? false };
  }
}
