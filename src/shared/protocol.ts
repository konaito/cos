export const SERVER_HEADER = "x-cos-server";
export const UNREACHABLE_CODE = "server_unreachable";

export type RunStatus = "done" | "error" | "usage_limit" | "timeout" | "max_turns" | "aborted";

export type LimitInfo = {
  limitType?: string;
  resetsAt?: number;
  message: string;
};

// 画像の形式と、控えのファイルの拡張子。Claude が読める4つに限る。
export const IMAGE_TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" } as const;
export type ImageType = keyof typeof IMAGE_TYPES;
// 1通に添える枚数。
export const MAX_IMAGES = 5;
// 1枚の大きさ。base64 にすると約5MBで、API が1枚に許す大きさに収める。
export const MAX_IMAGE_BYTES = 3_750_000;
// 長い辺の画素数。会話に画像が20枚を超えてたまると、API はこれより大きい画像を断る。画面が縮めてから送る。
export const MAX_IMAGE_EDGE = 2000;
// data は、見出し（data:…;base64,）の無い base64。
export type ImageUpload = { mediaType: string; data: string };
// 会話のログの images は、置いた画像の名前（<中身の SHA-256>.<拡張子>）。中身はここから読む。
export const imagePath = (name: string) => `/api/images/${name}`;
// 画像つきの文は、文だけの送信と口を分ける。画像を知らない古いサーバーはこの口を持たないので 404 を返し、文だけを受け取ることがない。
export const messagesPath = (conversationId: string, images: number) => `/api/conversations/${conversationId}/messages${images > 0 ? "/images" : ""}`;

export type EventBody =
  // 送った文は、まず待ちに入る（user_queued）。CoS に渡ると user、渡る前に取り消すと user_canceled が続く。
  | { kind: "user_queued"; messageId: string; text: string; images?: string[] }
  | { kind: "user_canceled"; messageId: string }
  // during は、CoS の返事の途中で渡したことを示す。
  | { kind: "user"; text: string; images?: string[]; messageId?: string; during?: true }
  // 終わった bot の結果を CoS に渡した。持ち主の文が無くても、ここから CoS の返事が始まる。
  | { kind: "notices"; jobIds: string[]; during?: true }
  | { kind: "run_started"; profile: string; model?: string; sessionId?: string; agents: string[] }
  | { kind: "text"; text: string; jobId?: string }
  | { kind: "text_delta"; delta: string; jobId?: string }
  | { kind: "tool_call"; id: string; name: string; input: unknown; jobId?: string }
  | { kind: "tool_result"; id: string; output: string; isError: boolean; jobId?: string }
  | { kind: "job_started"; jobId: string; botId: string; description: string; prompt: string; parentJobId?: string; detached?: true }
  // detached の仕事は CoS の返事（run）が終わっても動き続け、job_finished だけで終わる。無印は、run と一緒に終わる古い記録。
  | { kind: "job_message"; jobId: string; text: string }
  | { kind: "job_resumed"; jobId: string }
  | { kind: "job_finished"; jobId: string; botId: string; status: RunStatus; reply: string; durationMs?: number }
  | {
      kind: "run_finished";
      status: RunStatus;
      // サーバーが止まって途中で終わった返事。立て直したときに書く。
      interrupted?: true;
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
  // CoS の返事か、bot のどれかが動いている。
  running: boolean;
  // CoS が返事をしている。
  replying: boolean;
  lastStatus?: RunStatus;
};

// Claude Code の記録へのリンク。none は、まだ1度も動いていない。unreadable は、あるかもしれないが今は読めない。
export type SessionLink =
  | { state: "none" }
  | { state: "present"; sessionId: string; command: string }
  | { state: "missing"; sessionId: string }
  | { state: "unreadable"; sessionId: string; reason: string };
export type ConversationSessions = { entrance: SessionLink; jobs: Record<string, SessionLink> };

export type ServerState = {
  agentsDir: string;
  settingsFile: string;
  space: string;
  limit?: LimitInfo & { profile: string };
  limits: { maxTurns: number; timeoutMs: number };
};

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

// 画面で選んだ CoS のモデルと effort。無い項目は、サーバーの設定のまま。
export type ModelChoice = { model?: string; effort?: Effort };
export type ModelSettings = {
  models: { value: string; label: string; efforts: Effort[] }[];
  // 選ばないときに使うもの。
  fallback: { label: string; efforts: Effort[]; effort?: Effort };
  choice: ModelChoice;
};

// messageId は画面が作る。同じ ID を2回送っても、1通として扱う。
export type SendMessageRequest = { text: string; messageId?: string; images?: ImageUpload[] };
export type SendMessageResponse = { accepted: true; messageId: string } | { accepted: false; reason: string };
export type CancelMessageResponse = { canceled: boolean };
// reply は CoS のいまの返事だけ、all は会話の bot も全部止める。
export type StopScope = "reply" | "all";
export type StopRequest = { scope?: StopScope };
export type StopResponse = { stopped: boolean };

export const ENTRANCE_AGENT = "cos";
export const AGENT_TOOL_NAMES = ["Agent", "Task"];
export const START_BOT_TOOL = "mcp__cos__start_bot";
export const LIST_BOTS_TOOL = "mcp__cos__list_bots";
export const TELL_BOT_TOOL = "mcp__cos__tell_bot";
export const STOP_BOT_TOOL = "mcp__cos__stop_bot";
export const LEAD_TOOLS = [START_BOT_TOOL, LIST_BOTS_TOOL, TELL_BOT_TOOL, STOP_BOT_TOOL];
export const ADD_BOT_TOOL = "mcp__cos__add_bot";
