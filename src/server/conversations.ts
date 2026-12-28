import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConversationSummary, JobSummary, LimitInfo, StopScope } from "../shared/protocol.ts";
import type { runTurn } from "./claude.ts";
import type { Config } from "./config.ts";
import { Crew, type CrewState } from "./crew.ts";
import type { EventLog, EventLogs } from "./events.ts";

type ConversationRecord = Omit<ConversationSummary, "running" | "replying"> & CrewState;

export type SendResult = { accepted: true; messageId: string } | { accepted: false; reason: string };

export type RunListeners = {
  onLimit?: (limit: LimitInfo, profile: string) => void;
  onLoaded?: (agents: string[]) => void;
  // 試験で Claude Code の代わりに入れる。
  turn?: typeof runTurn;
};

const NEW_TITLE = "新しい会話";
const MESSAGE_ID = /^[\w-]{1,64}$/;

export class ConversationManager {
  readonly #crews = new Map<string, Crew>();
  private readonly dir: string;

  constructor(
    private readonly config: Config,
    private readonly logs: EventLogs,
    private readonly listeners: RunListeners = {},
  ) {
    this.dir = join(config.home, "conversations");
    mkdirSync(this.dir, { recursive: true });
  }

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
  send(id: string, text: string, messageId: string = crypto.randomUUID()): SendResult {
    const record = this.read(id);
    if (!record) return { accepted: false, reason: "会話が無い" };
    if (!MESSAGE_ID.test(messageId)) return { accepted: false, reason: "messageId に使えない文字がある" };
    const trimmed = text.trim();
    if (trimmed === "") return { accepted: false, reason: "本文が空" };
    if (record.title === NEW_TITLE) record.title = trimmed.replace(/\s+/g, " ").slice(0, 40);
    this.save({ ...record, updatedAt: new Date().toISOString() });
    this.#crew(id).send(trimmed, messageId);
    return { accepted: true, messageId };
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

  // 前のサーバーと一緒に止まった返事と bot を閉じ、残った担当を外し、待っている文があれば続きを始める。
  async recover(): Promise<void> {
    for (const { id } of this.list()) {
      const crew = this.#crew(id);
      crew.recover();
      await crew.releaseLeftovers();
    }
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
