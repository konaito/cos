
export type RunStatus = "done" | "error" | "usage_limit" | "timeout" | "max_turns" | "aborted";

// lost は、サーバーが止まって、どう終わったか分からない。
export type CommandStatus = "done" | "failed" | "stopped" | "lost";
// 画面が指定するのは、控えにあるブロックだけ。code は、画面に出ている中身が控えと同じかの確かめに使う。動かすのは控えの側。
export type RunCommandRequest = { textSeq: number; offset: number; code: string };
export type RunCommandResponse = { commandId: string };
export const commandsPath = (conversationId: string) => `/api/conversations/${conversationId}/commands`;
// 持ち主の1回の許可を待っている操作。
export type Permit = { id: string; bot: string; kind: string; command: string; cwd: string; askedAt: string };
export type PermitDecision = { allow: boolean };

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
export type FileUpload = { name: string; data: string };
// stored は置いたファイルの名前（<中身の SHA-256>.<拡張子>）、name は添えた人の付けた名前。
export type SentFile = { stored: string; name: string };
// 1通に添えた物。
export type Attached = { images?: string[]; files?: SentFile[] };
export const attachedOf = ({ images, files }: Attached): Attached => ({ ...(images?.length ? { images } : {}), ...(files?.length ? { files } : {}) });
export const filePath = (stored: string) => `/api/uploads/${stored}`;
// 会話のログの images は、置いた画像の名前（<中身の SHA-256>.<拡張子>）。中身はここから読む。
export const imagePath = (name: string) => `/api/images/${name}`;
// 画像つきの文は、文だけの送信と口を分ける。画像を知らない古いサーバーはこの口を持たないので 404 を返し、文だけを受け取ることがない。
// ファイルつきの文も同じ理由で口を分ける。画像の口しか持たないサーバーは、files を読み捨てる。
export const messagesPath = (conversationId: string, images: number, files = 0) => `/api/conversations/${conversationId}/messages${files > 0 ? "/files" : images > 0 ? "/images" : ""}`;

// brief を知らない古いサーバーは、全文を流す。
// slept を知らない古い画面は、知らない種類の出来事を受けると壊れるので、頼んだ画面にだけ job_slept を流す。
export const eventsPath = (conversationId: string, after: string) => `/api/conversations/${conversationId}/events?after=${encodeURIComponent(after)}&brief=1&slept=1`;
// brief の流れで、過去の分の前と後に送る SSE の種類。
export const REPLAY_STARTED = "replay";
export const REPLAY_ENDED = "ready";
// 接続が生きている知らせの SSE の種類。data は、次を送るまでの間隔（ミリ秒）。
// SSE のコメント行は EventSource から見えないので、種類を付けて送る。古い画面は、知らない種類を読まない。
export const PING = "ping";
// 返事の途中までの本文の SSE の種類。記録に残らないので、つないだ時にサーバーが持っている全文を送る。data は Draft の配列。
export const DRAFTS = "drafts";
export type Draft = { jobId?: string; text: string };
export const toolPath = (conversationId: string, toolId: string) => `/api/conversations/${conversationId}/tools/${encodeURIComponent(toolId)}`;

// CoS に渡す1通の中身。
export type Said = { text: string } & Attached;

// bot を立てた時点の、過去の実行から出した所要時間。count は元にした件数で、少ないときは中央値と p90 を付けない。
export type Estimate = { count: number; medianMs?: number; p90Ms?: number };

export type EventBody =
  // 送った文は、まず待ちに入る（user_queued）。CoS に渡ると user、渡る前に取り消すと user_canceled が続く。
  | ({ kind: "user_queued"; messageId: string; text: string } & Attached)
  | { kind: "user_canceled"; messageId: string }
  // during は、CoS の返事の途中で渡したことを示す。
  | ({ kind: "user"; text: string; messageId?: string; during?: true } & Attached)
  // 終わった bot の結果を CoS に渡した。持ち主の文が無くても、ここから CoS の返事が始まる。
  // commandIds は、持ち主が再生ボタンで動かして終わったコマンド。
  // retry は、持ち主がエラーの返事を「もう一度試す」で始め直した返事。
  | { kind: "notices"; jobIds: string[]; commandIds?: string[]; during?: true; retry?: true }
  // 持ち主が会話のコードブロックを動かした。textSeq はその本文の出来事の番号、offset は本文の中のブロックの位置。
  | { kind: "command_started"; commandId: string; textSeq: number; offset: number; code: string }
  | { kind: "command_output"; commandId: string; chunk: string }
  // tail は、控えの上限を超えたときの最後の部分。omitted は、その間の省いた字数。
  | { kind: "command_finished"; commandId: string; status: CommandStatus; exitCode?: number; reason?: string; durationMs: number; tail?: string; omitted?: number }
  | { kind: "command_cleared"; commandId: string }
  | { kind: "run_started"; profile: string; model?: string; sessionId?: string; agents: string[] }
  | { kind: "text"; text: string; jobId?: string }
  | { kind: "text_delta"; delta: string; jobId?: string }
  // omitted は、画面が brief で頼んだ流れで、長い中身を省いた印。記録には付かない。全文は toolPath から読む。
  | { kind: "tool_call"; id: string; name: string; input: unknown; jobId?: string; omitted?: true }
  | { kind: "tool_result"; id: string; output: string; isError: boolean; jobId?: string; omitted?: true }
  | { kind: "job_started"; jobId: string; botId: string; description: string; prompt: string; parentJobId?: string; detached?: true; estimate?: Estimate }
  // detached の仕事は CoS の返事（run）が終わっても動き続け、job_finished だけで終わる。無印は、run と一緒に終わる古い記録。
  | { kind: "job_message"; jobId: string; text: string }
  // estimate は、tell_bot で続きから動かしたときの、続きの実行の見込み。
  | { kind: "job_resumed"; jobId: string; estimate?: Estimate }
  // bot が終わっていない間に、パソコンがスリープしていた時間。経過時間から引く。
  | { kind: "job_slept"; jobId: string; ms: number }
  // rebuilt は、Claude Code の記録から作り直した終わり。durationMs は実測ではない。
  | { kind: "job_finished"; jobId: string; botId: string; status: RunStatus; reply: string; durationMs?: number; rebuilt?: true }
  | {
      kind: "run_finished";
      status: RunStatus;
      // サーバーが止まって途中で終わった返事。立て直したときに書く。
      interrupted?: true;
      // サーバーの更新のために途中で止めた返事。続きは、更新の後に自動で始まる。
      paused?: true;
      detail?: string;
      limit?: LimitInfo;
      turns?: number;
      usage?: RunUsage;
      durationMs: number;
      // 待っている文や bot の知らせがあるのに、持ち主が次に送るまで始めないことを示す。
      held?: true;
      // Claude Code が読む前に終わった文。サーバーを立て直しても、次の返事で渡し直す。
      carried?: Said[];
      // サーバーの知らせ。返事の終わりではないので、返事の成功と失敗の判定には混ぜない。
      notice?: Notice;
      // エラーで終わった返事を、始め直すときに引き継ぐ物。
      retry?: RetrySource;
    };

// byOwner は、その返事に持ち主の文が届いていたか。read は、依頼が AI の会話に読まれたか。
// provider は、読んだのが cam のほかのときの、そのプロバイダー。
export type RetrySource = { byOwner: boolean; read: boolean; provider?: string };

// 解消をどう見分けるか。record の failedAt は書けなかった時刻で、知らせは返事の後まで遅れて足すので別に持つ。
export type Notice = { of: "log" } | { of: "record"; failedAt: string } | { of: "other" };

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

export type MemoryFile = { file: string; content: string; updatedAt: string };

// 画面に返すだけの形は views.ts にある。型だけなので、実行時には何も読み込まない。
export type * from "./views.ts";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

// 画面で選んだプロバイダー、モデル、effort。無い項目は、サーバーの設定のまま。
// effort の段階はプロバイダーごとに違うので、型では決めない。
export type ModelChoice = { provider?: string; model?: string; effort?: string };

// messageId は画面が作る。同じ ID を2回送っても、1通として扱う。
export type SendMessageRequest = { text: string; messageId?: string; images?: ImageUpload[]; files?: FileUpload[] };
export type SendMessageResponse = { accepted: true; messageId: string } | { accepted: false; reason: string };
export type CancelMessageResponse = { canceled: boolean };
// reply は CoS のいまの返事だけ、all は会話の bot も全部止める。
export type StopScope = "reply" | "all";
export type StopRequest = { scope?: StopScope };
export type StopResponse = { stopped: boolean };
export const retryPath = (conversationId: string) => `/api/conversations/${conversationId}/retry`;
// seq は、やり直す返事の run_finished の番号。後に会話が進んでいれば断る。
export type RetryRequest = { seq: number };
export type RetryResponse = { retried: true };

// ターミナルで続けた返事の run_started の profile。
export const TERMINAL = "端末";
export const ENTRANCE_AGENT = "cos";
export const AGENT_TOOL_NAMES = ["Agent", "Task"];
export const START_BOT_TOOL = "mcp__cos__start_bot";
export const LIST_BOTS_TOOL = "mcp__cos__list_bots";
export const TELL_BOT_TOOL = "mcp__cos__tell_bot";
export const STOP_BOT_TOOL = "mcp__cos__stop_bot";
export const LEAD_TOOLS = [START_BOT_TOOL, LIST_BOTS_TOOL, TELL_BOT_TOOL, STOP_BOT_TOOL];
export const ADD_BOT_TOOL = "mcp__cos__add_bot";
export const REMOVE_BOT_TOOL = "mcp__cos__remove_bot";
export const BOT_MAKER_TOOLS = [ADD_BOT_TOOL, "mcp__cos__edit_bot", REMOVE_BOT_TOOL, "mcp__cos__restore_bot"];
// 足した bot を足す、直す、消す道具を持つ標準の bot。CoS は、持ち主の文が入った返事でだけこの bot を動かせる。
export const BOT_MAKER = "bot-maker";
