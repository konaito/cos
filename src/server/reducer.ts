import type { SDKMessage, TerminalReason } from "@anthropic-ai/claude-agent-sdk";
import { AGENT_TOOL_NAMES, LEAD_TOOLS, type EventBody, type LimitInfo, type RunStatus, type RunUsage } from "../shared/protocol.ts";
import { ApiFailure, isTransient } from "./apifailure.ts";
import { clip, usageOf, type ModelUsage } from "./display.ts";
import { redact } from "./redact.ts";

const SUBSCRIPTION_KEY_SOURCES = new Set(["none", "oauth"]);
// 利用上限は再試行を待たずに止める。過負荷（529）は利用枠と関係が無いので、ほかの一時的なエラーと同じに扱う。
const NO_RETRY_ERRORS = new Set(["rate_limit"]);
const FATAL_ASSISTANT_ERRORS = new Set([
  "authentication_failed",
  "oauth_org_not_allowed",
  "account_on_hold",
  "verification_required",
  "billing_error",
  "invalid_request",
  "model_not_found",
  "cloud_credential_error",
  "overloaded",
]);
// 待っても直らない種類は、ここで打ち切る。一時的な種類は Claude Code が諦めるまで待つ。
const MAX_LASTING_RETRIES = 3;
// 持ち主が次にできること。ここに無い種類は、API の文をそのまま出す。
const ERROR_HINTS: Partial<Record<string, string>> = {
  authentication_failed: "ログインが切れているか、アカウントが使えません。実行したアカウントでログインし直してください",
  oauth_org_not_allowed: "このアカウントの組織では使えません",
  account_on_hold: "アカウントが保留になっています。claude.ai で確認してください",
  verification_required: "アカウントの確認が要ります。claude.ai で確認してください",
  billing_error: "支払いの状態を確認してください",
  invalid_request: "API が依頼を受け付けませんでした。くり返し起きるときは、新しい会話で頼み直してください",
  model_not_found: "モデルを使えません。選んだモデルと設定を確認してください",
  cloud_credential_error: "クラウドの認証情報を確認してください",
  overloaded: "API が混み合っています（利用上限ではありません）。少し待ってから送り直してください",
  server_error: "API 側のエラーです。少し待ってから送り直してください",
  max_output_tokens: "返事が出力の上限を超えました。分けて頼んでください",
};

const CONTEXT_HINT = "会話が長くなりすぎて、続けられません。新しい会話で頼み直してください";

// result が success でも、ここに当たる終わり方は、仕事を終えていない。
const UNFINISHED: Partial<Record<TerminalReason, string>> = {
  blocking_limit: CONTEXT_HINT,
  rapid_refill_breaker: "圧縮してもすぐに文脈が埋まるので停止しました。大きいファイルや出力を分けて頼んでください",
  prompt_too_long: CONTEXT_HINT,
  image_error: "画像を処理できずに停止しました",
  model_error: "モデルの呼び出しに失敗して停止しました",
  api_error: "API のエラーで停止しました",
  malformed_tool_use_exhausted: "ツールの呼び出しを作れずに停止しました",
  stop_hook_prevented: "hook が止めました",
  hook_stopped: "hook が止めました",
  tool_deferred: "ツールの実行が保留されて停止しました",
  tool_deferred_unavailable: "保留したツールが無くなって停止しました",
  conversation_ended: "モデルが会話を打ち切りました",
  budget_exhausted: "予算の上限に達しました",
  five_hour_line_reached: "5時間枠の線に達して停止しました",
  structured_output_retry_exhausted: "決まった形の出力を作れずに停止しました",
  turn_setup_failed: "返事の準備に失敗しました",
};

const CUT_SHORT: Partial<Record<string, string>> = {
  refusal: "モデルが依頼を断りました",
  max_tokens: "出力の上限に達して、返事が途中で切れました",
  model_context_window_exceeded: "文脈の上限に達して、返事が途中で切れました",
};

const ERROR_RESULTS: Partial<Record<string, string>> = {
  error_during_execution: "実行中にエラーが起きました",
  error_max_budget_usd: "予算の上限に達しました",
  error_max_structured_output_retries: "決まった形の出力を作れませんでした",
};

const MAKES_ARTIFACT = /\bgh\s+(pr|issue)\s+create\b|\bgit\b.*\bworktree\s+add\b/;

export type Outcome = {
  status: RunStatus;
  detail?: string;
  limit?: LimitInfo;
  text: string;
  turns?: number;
  usage?: RunUsage;
};

type Reduced = { events: EventBody[]; stop: boolean };

type ContentBlock = { type: string; [key: string]: unknown };
type SystemMessage = Extract<SDKMessage, { type: "system" }>;
type OpenJob = { botId: string; description: string; startedAt: number; lastText: string; turnLimited?: boolean; taskStatus?: "completed" | "failed" | "stopped"; summary?: string };

const NOTHING: Reduced = { events: [], stop: false };
const STOP: Reduced = { events: [], stop: true };

const joined = (parts: string[]) => parts.filter((part) => part !== "").join("\n\n");

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === undefined || content === null ? "" : JSON.stringify(content);
  return content
    .map((block: ContentBlock) => (block.type === "text" ? String(block.text ?? "") : `[${block.type}]`))
    .join("\n");
}

function madeProgress(message: SDKMessage): boolean {
  if (message.type === "assistant") return message.error === undefined;
  return message.type === "user" || (message.type === "stream_event" && message.event.type === "content_block_delta");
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
  // 流れている途中で、まだ発言として届いていない文。CoS の分は鍵が空。
  private drafts = new Map<string, string>();
  private compactError?: string;
  private writesLost?: string;
  private artifacts = new Set<string>();
  private readonly apiFailure: ApiFailure;

  constructor(private readonly now: () => number = Date.now) {
    this.apiFailure = new ApiFailure(now);
  }

  get apiError(): string | undefined {
    return this.apiFailure.describe();
  }

  handle(message: SDKMessage): Reduced {
    if (madeProgress(message)) this.apiFailure.clear();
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

  // 途中で止まると発言として届かない、流れた分の文。呼んだ側が記録に残す。
  flushDrafts(): EventBody[] {
    const events: EventBody[] = [];
    for (const [jobId, text] of this.drafts) {
      if (text.trim() === "") continue;
      if (jobId === "") {
        this.lastText = text;
        if (this.outcome) this.outcome.text = text;
      }
      events.push({ kind: "text", text, ...(jobId ? { jobId } : {}) });
    }
    this.drafts.clear();
    return events;
  }

  // 返事が終わった後に、結果へ足す。続きに効くので、成功で終わった返事でも知らせる。
  settle(): void {
    if (this.writesLost !== undefined) {
      const lost = `Claude Code が会話の記録を書けませんでした（${this.writesLost}）。ディスクの空き容量を確認してください。続きでは、この返事の一部が抜けることがあります`;
      if (this.outcome?.status === "done") this.outcome = { ...this.outcome, status: "error", detail: lost };
      else if (this.outcome) this.outcome.detail = [this.outcome.detail, lost].filter(Boolean).join("\n");
      this.writesLost = undefined;
    }
    if (this.compactError !== undefined && this.outcome && this.outcome.status !== "done") {
      this.outcome.detail = [this.outcome.detail, `会話の圧縮に失敗しました: ${redact(this.compactError)}`].filter(Boolean).join("\n");
      this.compactError = undefined;
    }
  }

  fail(status: RunStatus, detail: string, limit?: LimitInfo): void {
    if (this.outcome && this.outcome.status !== "done") return;
    this.outcome = { status, detail: this.explained(status, detail), limit, text: this.lastText };
  }

  private explained(status: RunStatus, detail: string): string {
    return redact([detail, status === "error" ? this.apiError : undefined].filter(Boolean).join("\n"));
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
        reply: joined([detail, job.lastText]),
        durationMs: this.now() - job.startedAt,
      });
    }
    this.jobs.clear();
    return events;
  }

  private system(message: SystemMessage): Reduced {
    switch (message.subtype) {
      case "init":
        return this.started(message);
      case "api_retry":
        return this.retrying(message);
      case "status":
        if (message.compact_result === "failed") this.compactError = message.compact_error ?? "理由は届いていません";
        return NOTHING;
      case "compact_boundary":
        this.compactError = undefined;
        return NOTHING;
      case "session_writes_lost":
        this.writesLost = message.error_code;
        return NOTHING;
      case "model_refusal_no_fallback":
        this.fail("error", `モデルが依頼を断りました: ${message.content}`);
        return NOTHING;
      case "task_notification": {
        const job = message.tool_use_id ? this.jobs.get(message.tool_use_id) : undefined;
        if (job) {
          job.taskStatus = message.status;
          job.summary = message.summary;
          job.turnLimited = (message as { turn_limit?: unknown }).turn_limit !== undefined;
        }
        return NOTHING;
      }
      default:
        return NOTHING;
    }
  }

  private started(message: Extract<SystemMessage, { subtype: "init" }>): Reduced {
    this.sessionId = message.session_id;
    this.model = message.model;
    this.agents = message.agents ?? [];
    if (!SUBSCRIPTION_KEY_SOURCES.has(message.apiKeySource)) {
      this.fail(
        "error",
        `サブスクリプション以外の認証（${message.apiKeySource}）で実行しようとしたので停止しました。従量課金を避けるため、API キーでは実行しません`,
      );
      return STOP;
    }
    // CoS の道具（bot を立てる物）が使えないまま動くと、頼めたように見える返事になる。
    // 利用者の MCP サーバーは、認証待ちや停止があっても、普通の Claude Code と同じにそのまま動かす。
    const broken = (message.mcp_servers ?? []).filter((server) => server.name === "cos" && (server.status === "failed" || server.status === "needs-auth" || server.status === "disabled"));
    if (broken.length === 0) return NOTHING;
    this.fail("error", `ツールの接続（MCP）に失敗したので停止しました: ${broken.map((server) => `${server.name}（${server.status}）`).join("、")}`);
    return STOP;
  }

  private retrying(message: Extract<SystemMessage, { subtype: "api_retry" }>): Reduced {
    if (NO_RETRY_ERRORS.has(message.error)) {
      if (message.usage_limit) {
        this.rateLimit = { limitType: message.usage_limit.rate_limit_type, resetsAt: message.usage_limit.resets_at };
      }
      this.limited(`API が ${message.error}（${message.error_status ?? "応答なし"}）を返しました`);
      return STOP;
    }
    const lasting = !isTransient(message) && message.attempt > MAX_LASTING_RETRIES;
    this.apiFailure.retried(message, lasting);
    if (!lasting) return NOTHING;
    this.fail("error", `${message.error} のエラーが${MAX_LASTING_RETRIES}回のやり直しでも直らないので停止しました`);
    return STOP;
  }

  private rateLimitEvent(info: Extract<SDKMessage, { type: "rate_limit_event" }>["rate_limit_info"]): Reduced {
    this.rateLimit = { limitType: info.rateLimitType, resetsAt: info.resetsAt };
    if (info.status !== "rejected") return NOTHING;
    this.limited("利用上限に達しました");
    return STOP;
  }

  private limited(raw: string): void {
    const message = redact(raw);
    this.fail("usage_limit", message, { ...this.rateLimit, message });
  }

  private partial(message: Extract<SDKMessage, { type: "stream_event" }>): Reduced {
    const event = message.event;
    const jobId = message.parent_tool_use_id ?? undefined;
    // 始め直した返事は、前の流れかけを捨てる。
    if (event.type === "message_start") this.drafts.delete(jobId ?? "");
    if (event.type !== "content_block_delta" || event.delta.type !== "text_delta") return NOTHING;
    this.drafts.set(jobId ?? "", (this.drafts.get(jobId ?? "") ?? "") + event.delta.text);
    return { events: [{ kind: "text_delta", delta: event.delta.text, ...(jobId ? { jobId } : {}) }], stop: false };
  }

  private assistant(message: Extract<SDKMessage, { type: "assistant" }>): Reduced {
    const content = message.message.content as unknown as ContentBlock[];
    if (message.error) {
      this.apiFailure.refused(message as unknown as Parameters<ApiFailure["refused"]>[0]);
      return this.refused(message.error, blockText(content));
    }
    const jobId = message.parent_tool_use_id ?? undefined;
    if (jobId === undefined && message.message.id !== this.lastResponse) {
      this.lastResponse = message.message.id;
      this.rounds++;
    }
    const events: EventBody[] = [];
    for (const block of content) {
      if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) events.push(this.said(block.text, jobId));
      else if (block.type === "tool_use") events.push(...this.called(block, jobId));
    }
    return { events, stop: false };
  }

  private refused(error: string, text: string): Reduced {
    if (NO_RETRY_ERRORS.has(error)) {
      this.limited(text || `API が ${error} を返しました`);
      return STOP;
    }
    if (!FATAL_ASSISTANT_ERRORS.has(error)) return NOTHING;
    const hint = ERROR_HINTS[error];
    this.fail("error", `${error}: ${text}${hint ? `\n${hint}` : ""}`);
    return STOP;
  }

  private said(text: string, jobId: string | undefined): EventBody {
    this.drafts.delete(jobId ?? "");
    if (jobId) {
      const job = this.jobs.get(jobId);
      if (job) job.lastText = text;
    } else {
      this.lastText = text;
    }
    return { kind: "text", text, ...(jobId ? { jobId } : {}) };
  }

  private called(block: ContentBlock, jobId: string | undefined): EventBody[] {
    const id = String(block.id);
    const name = String(block.name);
    const input = (block.input ?? {}) as Record<string, unknown>;
    if (AGENT_TOOL_NAMES.includes(name)) {
      const word = (value: unknown) => (typeof value === "string" ? value : "");
      const botId = word(input.subagent_type);
      const description = word(input.description);
      this.jobs.set(id, { botId, description, startedAt: this.now(), lastText: "" });
      return [{ kind: "job_started", jobId: id, botId, description, prompt: word(input.prompt), ...(jobId ? { parentJobId: jobId } : {}) }];
    }
    if (typeof input.command === "string" && MAKES_ARTIFACT.test(input.command)) this.making.set(id, input.command);
    const call: EventBody = { kind: "tool_call", id, name, input, ...(jobId ? { jobId } : {}) };
    if (!LEAD_TOOLS.includes(name)) return [call];
    this.quiet.set(id, call);
    return [];
  }

  private user(message: Extract<SDKMessage, { type: "user" }>): Reduced {
    const content = message.message.content;
    if (!Array.isArray(content)) return NOTHING;
    const jobId = message.parent_tool_use_id ?? undefined;
    const events = (content as unknown as ContentBlock[]).flatMap((block): EventBody[] => {
      if (block.type !== "tool_result") return [];
      const id = String(block.tool_use_id);
      const text = blockText(block.content);
      const isError = block.is_error === true;
      const job = this.jobs.get(id);
      if (!job) return this.answered({ kind: "tool_result", id, output: clip(text), isError, ...(jobId ? { jobId } : {}) }, text);
      this.jobs.delete(id);
      return [this.jobFinished(id, job, text, isError)];
    });
    return { events, stop: false };
  }

  private jobFinished(jobId: string, job: OpenJob, text: string, isError: boolean): EventBody {
    const failed = isError || job.taskStatus === "failed" || job.taskStatus === "stopped";
    return {
      kind: "job_finished",
      jobId,
      botId: job.botId,
      status: failed ? "error" : job.turnLimited ? "max_turns" : "done",
      reply: failed || job.turnLimited ? joined([text, job.lastText]) : job.summary || job.lastText || text,
      durationMs: this.now() - job.startedAt,
    };
  }

  // text は、切り詰める前の答え。
  private answered(answer: Extract<EventBody, { kind: "tool_result" }>, text: string): EventBody[] {
    const { id, isError } = answer;
    const call = this.quiet.get(id);
    this.quiet.delete(id);
    if (call && !isError) return [];
    if (!isError) this.noteArtifacts(id, text);
    return call ? [call, answer] : [answer];
  }

  private noteArtifacts(toolId: string, output: string): void {
    const command = this.making.get(toolId);
    if (command === undefined) return;
    this.making.delete(toolId);
    for (const url of output.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues)\/\d+/g) ?? []) this.artifacts.add(url);
    for (const path of command.match(/[^\s"']+\.wt\/[^\s"';&|]+/g) ?? []) this.artifacts.add(path);
  }

  private outOfTurns(turns: number, text: string): Outcome {
    return { status: "max_turns", detail: `ターン数の上限（${turns}）に達しました`, text, turns: this.turns };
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
    const text = message.subtype === "success" ? message.result || this.lastText : this.lastText;
    const reason = message.terminal_reason;
    if (message.subtype === "success" && !message.is_error) {
      const unfinished = (reason ? UNFINISHED[reason] : undefined) ?? CUT_SHORT[message.stop_reason ?? ""];
      if (reason === "max_turns") this.outcome = this.outOfTurns(message.num_turns, text);
      else if (unfinished) this.outcome = { status: "error", detail: `${unfinished}（${reason && UNFINISHED[reason] ? reason : message.stop_reason}）`, text, turns: this.turns };
      else this.outcome = { status: "done", text, turns: this.turns };
    } else if (message.subtype === "success") {
      const apiStatus = message.api_error_status;
      const detail = [message.result || `API のエラーで終わりました（${apiStatus ?? "応答なし"}）`, reason ? UNFINISHED[reason] : undefined].filter(Boolean).join("\n");
      if (apiStatus === 429) this.limited(detail);
      else this.fail("error", detail);
      this.outcome!.turns = this.turns;
    } else if (message.subtype === "error_max_turns") {
      this.outcome = this.outOfTurns(message.num_turns, text);
    } else {
      const startup = message.startup_failure_reason;
      const detail = [
        `${ERROR_RESULTS[message.subtype] ?? "エラーで終わりました"}（${message.subtype}）`,
        startup ? `Claude Code を起動できませんでした（${startup}）` : undefined,
        reason ? UNFINISHED[reason] : undefined,
        (message.errors ?? []).join(" / "),
      ];
      this.outcome = { status: "error", detail: this.explained("error", detail.filter(Boolean).join("\n")), text, turns: this.turns };
    }
    this.outcome!.usage = usage;
    return NOTHING;
  }
}
