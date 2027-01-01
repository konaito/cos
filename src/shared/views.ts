// サーバーが画面に返す形。型だけを置く。サーバーは、実行時には読み込まない（test/boundary.test.ts）。
// サーバーに届く形、ログのイベント、権限の型は protocol.ts に置く。値を足さず、ここからの import は import type だけにする。
import type { BotAccess, BotOrigin, Effort, LimitInfo, MemoryFile, MemoryScope, ModelChoice, RunningJob, RunStatus } from "./protocol.ts";

export type BotSummary = {
  name: string;
  origin: BotOrigin;
  access: BotAccess;
  clash?: string;
  description: string;
  file: string;
  tools?: string[];
  model?: string;
  memoryScope?: MemoryScope;
  maxTurns?: number;
  maxTotalTurns?: number;
  loadable: boolean;
  skipReason?: string;
  loadedLastRun?: boolean;
  entrance: boolean;
  jobCount: number;
  lastJobAt?: string;
  runningJobs: RunningJob[];
  memoryFileCount: number;
};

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

// 道具1回ぶんの、省かない中身。output が無いのは、まだ終わっていないとき。
export type ToolDetail = { input: unknown; output?: string };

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
  limits: { maxTurns: number };
  // 起動した時のコミット。古いサーバーは version と update を返さない。
  version?: string;
  update?: UpdateState;
};

// 更新役（scripts/update/）の直近の様子。phase が無いのは、更新役がまだ一度も動いていない。
export type UpdatePhase = "current" | "waiting" | "draining" | "applying" | "skipped" | "needs_owner" | "failed" | "rolled_back";
export type UpdateState = {
  // 更新のために、新しい返事と bot の開始を後に回している。
  holding: boolean;
  phase?: UpdatePhase;
  target?: string;
  reason?: string;
  // 持ち主がターミナルで打つコマンド。
  command?: string;
  applied?: { version: string; at: string };
};

export type ModelOption = { value: string; label: string; efforts: string[] };
// プロバイダーを使えない理由。resetsAt は、利用上限が解ける時刻（秒）。
export type ProviderTrouble = { kind: "missing" | "logged_out" | "usage_limit"; message: string; resetsAt?: number };
// 選ばないときに使うもの。
export type ModelFallback = { label: string; efforts: string[]; effort?: string };
// reason は、選べない理由。選べるものでは、一覧を取れないなどの注意。
// restricted は、実行する部分はあるが、この相手では使えないこと。fallback が無ければ、全体の fallback を使う。
export type ProviderInfo = {
  id: string;
  label: string;
  available: boolean;
  reason?: string;
  restricted?: true;
  models: ModelOption[];
  fallback?: ModelFallback;
  note?: string;
  trouble?: ProviderTrouble;
};

export type ModelSettings = {
  providers: ProviderInfo[];
  // 既定のプロバイダーのモデル。開いたままの前の版の画面が読む。
  models: ModelOption[];
  fallback: ModelFallback;
  choice: ModelChoice;
};

export type BotModelSettings = {
  providers: ProviderInfo[];
  // effortNote は、effort を画面で選べない理由。
  // refusals は、この bot では使えないプロバイダーと、その理由。
  bots: { name: string; fallback: ModelFallback; choice: ModelChoice; effortNote?: string; refusals?: Record<string, string> }[];
};
