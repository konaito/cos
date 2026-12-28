export const SERVER_HEADER = "x-cos-server";
export const UNREACHABLE_CODE = "server_unreachable";

export type RunStatus = "done" | "error" | "usage_limit" | "timeout" | "max_turns" | "aborted";

export type LimitInfo = {
  limitType?: string;
  resetsAt?: number;
  message: string;
};

export type EventBody =
  | { kind: "user"; text: string }
  | { kind: "run_started"; profile: string; model?: string; sessionId?: string; agents: string[] }
  | { kind: "text"; text: string; jobId?: string }
  | { kind: "text_delta"; delta: string; jobId?: string }
  | { kind: "tool_call"; id: string; name: string; input: unknown; jobId?: string }
  | { kind: "tool_result"; id: string; output: string; isError: boolean; jobId?: string }
  | { kind: "job_started"; jobId: string; botId: string; description: string; prompt: string; parentJobId?: string }
  | { kind: "job_finished"; jobId: string; botId: string; status: RunStatus; reply: string; durationMs?: number }
  | {
      kind: "run_finished";
      status: RunStatus;
      detail?: string;
      limit?: LimitInfo;
      turns?: number;
      usage?: RunUsage;
      durationMs: number;
    };

// CoS と bot を合わせた1通ぶんの消費。costUsd は API の定価に直した目安で、サブスクリプションの請求額ではない。
export type RunUsage = {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

export type TransientKind = "text_delta";
export type PersistedBody = Exclude<EventBody, { kind: TransientKind }>;
export type LogEvent = PersistedBody & { seq: number; at: string };
export type StreamEvent = LogEvent | (Extract<EventBody, { kind: TransientKind }> & { seq: null });

export type MemoryScope = "project" | "local" | "user";

export type RunningJob = { jobId: string; conversationId: string; description: string; startedAt: string };

export type BotOrigin = "default" | "local";
export type BotAccess = "none" | "read" | "write" | "manage" | "implement" | "verify";

export type BotSummary = {
  name: string;
  origin: BotOrigin;
  access: BotAccess;
  // 定義が求めているのに、設定で許されていない権限。
  missingAccess?: "read" | "write";
  clash?: string;
  description: string;
  file: string;
  tools?: string[];
  model?: string;
  memoryScope?: MemoryScope;
  maxTurns?: number;
  loadable: boolean;
  skipReason?: string;
  loadedLastRun?: boolean;
  entrance: boolean;
  jobCount: number;
  lastJobAt?: string;
  runningJobs: RunningJob[];
  memoryFileCount: number;
};

export type MemoryFile = { file: string; content: string; updatedAt: string };

export type JobSummary = {
  jobId: string;
  botId: string;
  conversationId: string;
  description: string;
  prompt: string;
  status: RunStatus | "running";
  reply: string;
  startedAt: string;
  endedAt?: string;
};

export type BotDetail = BotSummary & {
  definition: string;
  memoryDir?: string;
  memory: MemoryFile[];
  jobs: JobSummary[];
};

export type ConversationSummary = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  running: boolean;
  lastStatus?: RunStatus;
};

export type ServerState = {
  agentsDir: string;
  settingsFile: string;
  space: string;
  limit?: LimitInfo & { profile: string };
  limits: { maxTurns: number; timeoutMs: number };
};

export type SendMessageRequest = { text: string };
export type SendMessageResponse = { accepted: true } | { accepted: false; reason: string };

export const ENTRANCE_AGENT = "cos";
export const AGENT_TOOL_NAMES = ["Agent", "Task"];
export const ADD_BOT_TOOL = "mcp__cos__add_bot";
