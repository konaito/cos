import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConversationSummary, JobSummary, LimitInfo, RunStatus, RunUsage } from "../shared/protocol.ts";
import { clashes, readAgents } from "./agents.ts";
import { recordLocal } from "./botmaker.ts";
import { runClaude } from "./claude.ts";
import { Claims, claimRunner } from "./claims.ts";
import type { Config } from "./config.ts";
import type { EventLog, EventLogs } from "./events.ts";
import { parallelOf } from "./parallel.ts";
import { chooseProfile } from "./profile.ts";
import { foreignAgents, prepareSpace } from "./space.ts";

type ConversationRecord = Omit<ConversationSummary, "running"> & { sessionId?: string; unfinished?: string; claims?: string[] };

export type SendResult = { accepted: true; done: Promise<RunStatus> } | { accepted: false; reason: string };

export type RunListeners = {
  onLimit?: (limit: LimitInfo, profile: string) => void;
  onLoaded?: (agents: string[]) => void;
};

const NEW_TITLE = "新しい会話";

export class ConversationManager {
  private running = new Map<string, { abort: AbortController; done: Promise<RunStatus> }>();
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
      const keyOf = (jobId: string) => `${conversation.id}/${jobId}`;
      const running = this.running.has(conversation.id);
      for (const event of this.log(conversation.id).read()) {
        if (event.kind === "user") {
          for (const job of jobs.values()) {
            if (job.conversationId === conversation.id && job.status === "running") job.status = "aborted";
          }
        } else if (event.kind === "job_started") {
          jobs.set(keyOf(event.jobId), {
            jobId: event.jobId,
            botId: event.botId,
            conversationId: conversation.id,
            description: event.description,
            prompt: event.prompt,
            status: running ? "running" : "aborted",
            reply: "",
            startedAt: event.at,
          });
        } else if (event.kind === "job_finished") {
          const job = jobs.get(keyOf(event.jobId));
          if (job) Object.assign(job, { status: event.status, reply: event.reply, endedAt: event.at });
        }
      }
    }
    return [...jobs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  send(id: string, text: string): SendResult {
    const record = this.read(id);
    if (!record) return { accepted: false, reason: "会話が無い" };
    if (this.running.has(id)) return { accepted: false, reason: "前の依頼がまだ動いている" };
    const trimmed = text.trim();
    if (trimmed === "") return { accepted: false, reason: "本文が空" };

    const log = this.log(id);
    const before = log.read().flatMap((event) => (event.kind === "user" || (event.kind === "text" && event.jobId === undefined) ? [event.text] : [])).slice(-2).join("\n");
    log.append({ kind: "user", text: trimmed });
    if (record.title === NEW_TITLE) record.title = trimmed.replace(/\s+/g, " ").slice(0, 40);
    record.updatedAt = new Date().toISOString();
    this.save(record);

    const abort = new AbortController();
    const done = this.run(record, { text: trimmed, before }, abort.signal).finally(() => this.running.delete(id));
    this.running.set(id, { abort, done });
    return { accepted: true, done };
  }

  stop(id: string): boolean {
    const running = this.running.get(id);
    if (!running) return false;
    running.abort.abort();
    return true;
  }

  // サーバーが落ちた、通信が切れた、で外せなかった担当を外し直す。ほかの COS_HOME の担当には触らない。
  async releaseLeftovers(): Promise<void> {
    for (const { id } of this.list()) {
      const left = this.read(id)?.claims ?? [];
      if (left.length > 0 && !this.running.has(id)) await this.claimsOf(id, left).releaseAll();
    }
  }

  private claimsOf(id: string, leftovers: string[]): Claims {
    return new Claims(`cos:${id}:${Date.now().toString(36)}`, claimRunner(this.config.tracker?.script, this.config.space), (sessions) => {
      this.save({ ...this.read(id)!, claims: sessions.length > 0 ? sessions : undefined });
    }, leftovers, undefined, parallelOf(this.config).board);
  }

  private async run(record: ConversationRecord, asked: { text: string; before: string }, signal: AbortSignal): Promise<RunStatus> {
    const prompt = asked.text;
    const log = this.log(record.id);
    const started = Date.now();
    // 先に外さないと、同じ issue を頼み直したときに、自分の残りをほかの担当と読んで断る。
    const left = await this.claimsOf(record.id, record.claims ?? []).releaseAll();
    const claims = this.claimsOf(record.id, left);
    const finish = async (status: RunStatus, extra: { detail?: string; limit?: LimitInfo; turns?: number; usage?: RunUsage }) => {
      const left = await claims.releaseAll();
      if (left.length > 0) log.append({ kind: "text", text: `issue の担当を外せなかった: ${left.join("、")}。次にサーバーを立てたときと、この会話で次に送ったときに、もう一度外す` });
      log.append({ kind: "run_finished", status, durationMs: Date.now() - started, ...extra });
      this.save({ ...this.read(record.id)!, lastStatus: status, updatedAt: new Date().toISOString() });
      return status;
    };

    try {
      const agents = readAgents(this.config.agentsDir);
      const replaced = clashes(agents).filter((clash) => clash.replacesDefault);
      if (replaced.length > 0) throw new Error(`同じ name の bot があるので始めない。どちらが読まれるか決まらず、元の bot が差し替わる。片方の name を変えるか消す: ${replaced.map((clash) => `${clash.name}（${clash.files.join("、")}）`).join("、")}`);
      const foreign = foreignAgents(this.config.space);
      if (foreign.length > 0) throw new Error(`作業場所の側に bot の定義があるので始めない。リポジトリの定義より優先されるため、消してから送る: ${foreign.join("、")}`);
      recordLocal(this.config.agentsDir, "手で変えた分");
      prepareSpace(this.config, agents);
      const choice = await chooseProfile(this.config);
      if (!choice.ok) {
        this.listeners.onLimit?.(choice.limit, "all");
        return await finish("usage_limit", { detail: choice.limit.message, limit: choice.limit });
      }

      const result = await runClaude(this.config, {
        prompt: record.unfinished ? `（前の1通は途中で止まった。届いていた分は次のとおり。続きを頼まれたときだけ使う）\n${record.unfinished}\n\n${prompt}` : prompt,
        asked,
        launcher: choice.launcher,
        resume: record.sessionId,
        claims,
        signal,
        onEvent: (event) => {
          if (event.kind === "text_delta") log.emitTransient(event);
          else log.append(event);
        },
        onSession: ({ sessionId, model, agents }) => {
          this.save({ ...this.read(record.id)!, sessionId });
          this.listeners.onLoaded?.(agents);
          log.append({ kind: "run_started", profile: choice.profile, model, sessionId, agents });
        },
      });
      this.save({ ...this.read(record.id)!, unfinished: result.progress });
      if (result.limit) this.listeners.onLimit?.(result.limit, choice.profile);
      return await finish(result.status, { detail: result.detail, limit: result.limit, turns: result.turns, usage: result.usage });
    } catch (error) {
      return await finish("error", { detail: String(error) });
    }
  }

  private read(id: string): ConversationRecord | undefined {
    const path = join(this.dir, `${id}.json`);
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as ConversationRecord) : undefined;
  }

  private save(record: ConversationRecord): void {
    writeFileSync(join(this.dir, `${record.id}.json`), JSON.stringify(record, null, 2));
  }

  private summary(record: ConversationRecord): ConversationSummary {
    const { sessionId: _sessionId, unfinished: _unfinished, claims: _claims, ...rest } = record;
    return { ...rest, running: this.running.has(record.id) };
  }
}
