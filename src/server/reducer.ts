import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { AGENT_TOOL_NAMES, LEAD_TOOLS, type EventBody, type LimitInfo, type RunStatus, type RunUsage } from "../shared/protocol.ts";

const SUBSCRIPTION_KEY_SOURCES = new Set(["none", "oauth"]);
const NO_RETRY_ERRORS = new Set(["rate_limit", "overloaded"]);
const FATAL_ASSISTANT_ERRORS = new Set([
  "authentication_failed",
  "oauth_org_not_allowed",
  "account_on_hold",
  "verification_required",
  "billing_error",
  "invalid_request",
  "model_not_found",
  "cloud_credential_error",
]);
const MAX_TRANSIENT_RETRIES = 3;
const TOOL_OUTPUT_LIMIT = 8000;
const MAKES_ARTIFACT = /\bgh\s+(pr|issue)\s+create\b|\bgit\b.*\bworktree\s+add\b/;

export type Outcome = {
  status: RunStatus;
  detail?: string;
  limit?: LimitInfo;
  text: string;
  turns?: number;
  usage?: RunUsage;
};

type ModelUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  costUSD?: number;
};

function usageOf(models: Record<string, ModelUsage> | undefined): RunUsage | undefined {
  const entries = Object.values(models ?? {});
  if (entries.length === 0) return undefined;
  const sum = (pick: (model: ModelUsage) => number | undefined) => entries.reduce((total, model) => total + (pick(model) ?? 0), 0);
  return {
    costUsd: sum((model) => model.costUSD),
    inputTokens: sum((model) => model.inputTokens),
    outputTokens: sum((model) => model.outputTokens),
    cacheReadTokens: sum((model) => model.cacheReadInputTokens),
    cacheWriteTokens: sum((model) => model.cacheCreationInputTokens),
  };
}

export type Reduced = { events: EventBody[]; stop: boolean };

type ContentBlock = { type: string; [key: string]: unknown };
type OpenJob = { botId: string; description: string; startedAt: number; lastText: string; turnLimited?: boolean; taskStatus?: "completed" | "failed" | "stopped"; summary?: string };

const NOTHING: Reduced = { events: [], stop: false };

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === undefined || content === null ? "" : JSON.stringify(content);
  return content
    .map((block: ContentBlock) => (block.type === "text" ? String(block.text ?? "") : `[${block.type}]`))
    .join("\n");
}

function clip(text: string): string {
  return text.length > TOOL_OUTPUT_LIMIT
    ? `${text.slice(0, TOOL_OUTPUT_LIMIT)}\n…（${text.length - TOOL_OUTPUT_LIMIT}字を省いた）`
    : text;
}

export class MessageReducer {
  sessionId?: string;
  model?: string;
  agents: string[] = [];
  outcome?: Outcome;
  // 道具の呼び出しと答えの往復の数。
  rounds = 0;
  // Claude Code が読んだと返してきた文の uuid。
  readonly read = new Set<string>();
  private turns = 0;
  private lastResponse?: string;
  // bot を立てる道具などは、うまくいけば委譲のカードで見える。止められたときだけ、呼び出しとして見せる。
  private quiet = new Map<string, EventBody>();
  private lastText = "";
  private rateLimit?: { limitType?: string; resetsAt?: number };
  private jobs = new Map<string, OpenJob>();
  private making = new Map<string, string>();
  private artifacts = new Set<string>();

  constructor(private readonly now: () => number = Date.now) {}

  handle(message: SDKMessage): Reduced {
    for (const uuid of (message as { user_message_uuids?: string[] }).user_message_uuids ?? []) this.read.add(uuid);
    switch (message.type) {
      case "system":
        return this.system(message);
      case "rate_limit_event":
        return this.rateLimitEvent(message.rate_limit_info);
      case "stream_event":
        return this.partial(message);
      case "assistant":
        return this.assistant(message);
      case "user":
        return this.user(message);
      case "result":
        return this.result(message);
      default:
        return NOTHING;
    }
  }

  fail(status: RunStatus, detail: string, limit?: LimitInfo): void {
    if (this.outcome && this.outcome.status !== "done") return;
    this.outcome = { status, detail, limit, text: this.lastText };
  }

  // 途中で止まった bot が、そこまでに作った PR、issue、worktree。
  get made(): string[] {
    return [...this.artifacts];
  }

  closeOpenJobs(status: RunStatus, detail: string): EventBody[] {
    const events: EventBody[] = [];
    for (const [jobId, job] of this.jobs) {
      events.push({
        kind: "job_finished",
        jobId,
        botId: job.botId,
        status,
        reply: [detail, job.lastText].filter((part) => part !== "").join("\n\n"),
        durationMs: this.now() - job.startedAt,
      });
    }
    this.jobs.clear();
    return events;
  }

  private system(message: Extract<SDKMessage, { type: "system" }>): Reduced {
    if (message.subtype === "init") {
      this.sessionId = message.session_id;
      this.model = message.model;
      this.agents = message.agents ?? [];
      if (!SUBSCRIPTION_KEY_SOURCES.has(message.apiKeySource)) {
        this.fail(
          "error",
          `サブスクリプション以外の認証（${message.apiKeySource}）で動こうとしたので止めた。従量課金を避けるため、API 鍵では動かさない`,
        );
        return { events: [], stop: true };
      }
      return NOTHING;
    }
    if (message.subtype === "api_retry") {
      if (NO_RETRY_ERRORS.has(message.error)) {
        if (message.usage_limit) {
          this.rateLimit = { limitType: message.usage_limit.rate_limit_type, resetsAt: message.usage_limit.resets_at };
        }
        this.limited(`API が ${message.error}（${message.error_status ?? "応答なし"}）を返した`);
        return { events: [], stop: true };
      }
      if (message.attempt > MAX_TRANSIENT_RETRIES) {
        this.fail("error", `一時的なエラー（${message.error}）が${MAX_TRANSIENT_RETRIES}回続いたので止めた`);
        return { events: [], stop: true };
      }
      return NOTHING;
    }
    if (message.subtype === "task_notification" && message.tool_use_id) {
      const job = this.jobs.get(message.tool_use_id);
      if (job) {
        job.taskStatus = message.status;
        job.summary = message.summary;
        job.turnLimited = (message as { turn_limit?: unknown }).turn_limit !== undefined;
      }
    }
    return NOTHING;
  }

  private rateLimitEvent(info: Extract<SDKMessage, { type: "rate_limit_event" }>["rate_limit_info"]): Reduced {
    this.rateLimit = { limitType: info.rateLimitType, resetsAt: info.resetsAt };
    if (info.status !== "rejected") return NOTHING;
    this.limited("利用上限に達した");
    return { events: [], stop: true };
  }

  private limited(message: string): void {
    this.fail("usage_limit", message, { ...this.rateLimit, message });
  }

  private partial(message: Extract<SDKMessage, { type: "stream_event" }>): Reduced {
    const event = message.event;
    if (event.type !== "content_block_delta" || event.delta.type !== "text_delta") return NOTHING;
    const jobId = message.parent_tool_use_id ?? undefined;
    return { events: [{ kind: "text_delta", delta: event.delta.text, ...(jobId ? { jobId } : {}) }], stop: false };
  }

  private assistant(message: Extract<SDKMessage, { type: "assistant" }>): Reduced {
    const content = message.message.content as unknown as ContentBlock[];
    if (message.error) {
      const text = blockText(content);
      if (NO_RETRY_ERRORS.has(message.error)) {
        this.limited(text || `API が ${message.error} を返した`);
        return { events: [], stop: true };
      }
      if (FATAL_ASSISTANT_ERRORS.has(message.error)) {
        this.fail("error", `${message.error}: ${text}`);
        return { events: [], stop: true };
      }
      return NOTHING;
    }

    const jobId = message.parent_tool_use_id ?? undefined;
    if (jobId === undefined && message.message.id !== this.lastResponse) {
      this.lastResponse = message.message.id;
      this.rounds++;
    }
    const tag = jobId ? { jobId } : {};
    const events: EventBody[] = [];
    for (const block of content) {
      if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
        if (jobId) {
          const job = this.jobs.get(jobId);
          if (job) job.lastText = block.text;
        } else {
          this.lastText = block.text;
        }
        events.push({ kind: "text", text: block.text, ...tag });
      } else if (block.type === "tool_use") {
        const id = String(block.id);
        const name = String(block.name);
        const input = (block.input ?? {}) as Record<string, unknown>;
        if (AGENT_TOOL_NAMES.includes(name)) {
          const botId = typeof input.subagent_type === "string" ? input.subagent_type : "";
          const description = typeof input.description === "string" ? input.description : "";
          this.jobs.set(id, { botId, description, startedAt: this.now(), lastText: "" });
          events.push({
            kind: "job_started",
            jobId: id,
            botId,
            description,
            prompt: typeof input.prompt === "string" ? input.prompt : "",
            ...(jobId ? { parentJobId: jobId } : {}),
          });
        } else {
          if (typeof input.command === "string" && MAKES_ARTIFACT.test(input.command)) this.making.set(id, input.command);
          const call: EventBody = { kind: "tool_call", id, name, input, ...tag };
          if (LEAD_TOOLS.includes(name)) this.quiet.set(id, call);
          else events.push(call);
        }
      }
    }
    return { events, stop: false };
  }

  private user(message: Extract<SDKMessage, { type: "user" }>): Reduced {
    const content = message.message.content;
    if (!Array.isArray(content)) return NOTHING;
    const jobId = message.parent_tool_use_id ?? undefined;
    const events: EventBody[] = [];
    for (const block of content as unknown as ContentBlock[]) {
      if (block.type !== "tool_result") continue;
      const id = String(block.tool_use_id);
      const isError = block.is_error === true;
      const job = this.jobs.get(id);
      if (job) {
        this.jobs.delete(id);
        const failed = isError || job.taskStatus === "failed" || job.taskStatus === "stopped";
        events.push({
          kind: "job_finished",
          jobId: id,
          botId: job.botId,
          status: failed ? "error" : job.turnLimited ? "max_turns" : "done",
          reply: failed || job.turnLimited
            ? [blockText(block.content), job.lastText].filter((part) => part !== "").join("\n\n")
            : job.summary || job.lastText || blockText(block.content),
          durationMs: this.now() - job.startedAt,
        });
      } else {
        const call = this.quiet.get(id);
        this.quiet.delete(id);
        if (call && !isError) continue;
        if (call) events.push(call);
        if (!isError) this.noteArtifacts(id, blockText(block.content));
        events.push({ kind: "tool_result", id, output: clip(blockText(block.content)), isError, ...(jobId ? { jobId } : {}) });
      }
    }
    return { events, stop: false };
  }

  private noteArtifacts(toolId: string, output: string): void {
    const command = this.making.get(toolId);
    if (command === undefined) return;
    this.making.delete(toolId);
    for (const url of output.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues)\/\d+/g) ?? []) this.artifacts.add(url);
    for (const path of command.match(/[^\s"']+\.wt\/[^\s"';&|]+/g) ?? []) this.artifacts.add(path);
  }

  private result(message: Extract<SDKMessage, { type: "result" }>): Reduced {
    const usage = usageOf((message as { modelUsage?: Record<string, ModelUsage> }).modelUsage);
    // 返事の途中で足した文が道具の区切りに間に合わないと、1回の起動の中で返事が2回になる。
    this.turns += message.num_turns;
    if (this.outcome && this.outcome.status !== "done") {
      this.outcome.turns = this.turns;
      this.outcome.usage = usage;
      return NOTHING;
    }
    if (message.subtype === "success" && !message.is_error) {
      this.outcome = { status: "done", text: message.result || this.lastText, turns: this.turns };
    } else if (message.subtype === "success") {
      const apiStatus = (message as { api_error_status?: number }).api_error_status;
      if (apiStatus === 429) this.limited(message.result);
      else this.fail("error", message.result);
      this.outcome!.turns = this.turns;
    } else if (message.subtype === "error_max_turns") {
      this.outcome = {
        status: "max_turns",
        detail: `ターン数の上限（${message.num_turns}）に達した`,
        text: this.lastText,
        turns: this.turns,
      };
    } else {
      this.outcome = {
        status: "error",
        detail: `${message.subtype}: ${message.errors.join(" / ")}`,
        text: this.lastText,
        turns: this.turns,
      };
    }
    this.outcome!.usage = usage;
    return NOTHING;
  }
}
