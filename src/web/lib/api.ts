import type { AckRequest, AttentionState } from "../../shared/attention.ts";
import {
  commandsPath,
  eventsPath,
  messagesPath,
  retryPath,
  toolPath,
  type BotDetail,
  type BotSummary,
  type CancelMessageResponse,
  type ConversationSessions,
  type ConversationSummary,
  type ModelChoice,
  type ModelSettings,
  type BotModelSettings,
  type RetryRequest,
  type RetryResponse,
  type RunCommandRequest,
  type RunCommandResponse,
  type Permit,
  type PermitDecision,
  type SendMessageRequest,
  type SendMessageResponse,
  type ServerState,
  type StopRequest,
  type StopResponse,
  type StopScope,
  type ToolDetail,
} from "../../shared/protocol.ts";
import type { FileRef } from "../model/timeline.ts";
import { SUGGEST_PATH, WARM_PATH, type SuggestRequest, type SuggestResponse, type WarmRequest } from "../../shared/launcher.ts";
import { SEARCH_PATH, type SearchRequest, type SearchResponse } from "../../shared/search.ts";
import { SETTINGS_PATH, type SettingsChange, type SettingsView } from "../../shared/settings.ts";
import { dataUrl, uploadOf } from "./attach.ts";
import { byRecentUse } from "./bots.ts";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type ConnectionProblem = "unreachable";

// 間に立つ中継（dev:web の proxy など）の失敗。サーバーに届いたかは分からない。
const GATEWAY_STATUS = new Set([502, 504]);
// 返事の来ない送信を待ち続けると、後の文が送れず、取り消しもできない。
const SEND_TIMEOUT_MS = 120_000;

export function connectionProblem(reason: unknown): ConnectionProblem | undefined {
  if (reason instanceof TypeError) return "unreachable";
  if (reason instanceof ApiError && GATEWAY_STATUS.has(reason.status)) return "unreachable";
  return undefined;
}

async function toApiError(response: Response): Promise<ApiError> {
  const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
  return new ApiError(response.status, body?.error ?? `HTTP ${response.status}`);
}

async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { signal, headers: { accept: "application/json" } });
  if (!response.ok) throw await toApiError(response);
  return (await response.json()) as T;
}

async function post(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
}

// 届いたか分からない失敗は TypeError にする。画面は同じ ID で送り直すので、2通にはならない。
async function unsure<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (reason) {
    if (reason instanceof TypeError) throw reason;
    throw new TypeError(`サーバーの返事を受け取れませんでした（${String(reason)}）`);
  }
}

async function postJson<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const response = await post(path, body, signal);
  if (!response.ok) throw await toApiError(response);
  return (await response.json()) as T;
}

export const api = {
  state: (signal?: AbortSignal) => get<ServerState>("/api/state", signal),
  bots: async (signal?: AbortSignal) => byRecentUse(await get<BotSummary[]>("/api/bots", signal)),
  bot: (name: string, signal?: AbortSignal) => get<BotDetail>(`/api/bots/${encodeURIComponent(name)}`, signal),
  conversations: (signal?: AbortSignal) => get<ConversationSummary[]>("/api/conversations", signal),
  conversation: (id: string, signal?: AbortSignal) => get<ConversationSummary>(`/api/conversations/${id}`, signal),

  sessions: (id: string, signal?: AbortSignal) => get<ConversationSessions>(`/api/conversations/${id}/sessions`, signal),

  models: (signal?: AbortSignal) => get<ModelSettings>("/api/models", signal),
  attention: (signal?: AbortSignal) => get<AttentionState>("/api/attention", signal),
  ack: (body: AckRequest) => postJson<AttentionState>("/api/attention/ack", body),
  permits: (signal?: AbortSignal) => get<Permit[]>("/api/permits", signal),
  decidePermit: (id: string, allow: boolean) => postJson<Permit[]>(`/api/permits/${id}`, { allow } satisfies PermitDecision),
  chooseModel: (choice: ModelChoice) => postJson<ModelSettings>("/api/models", choice),
  botModels: (signal?: AbortSignal) => get<BotModelSettings>("/api/models/bots", signal),
  chooseBotModel: (name: string, choice: ModelChoice) => postJson<BotModelSettings>(`/api/models/bots/${encodeURIComponent(name)}`, choice),

  createConversation: () => postJson<ConversationSummary>("/api/conversations", {}),

  // 送った画像とファイルを、入力欄に戻せる形で読み直す。
  data: async (src: string): Promise<string> => {
    if (src.startsWith("data:")) return src;
    const response = await fetch(src);
    if (!response.ok) throw await toApiError(response);
    return dataUrl(await response.blob());
  },

  async send(id: string, messageId: string, text: string, images: string[] = [], files: FileRef[] = []): Promise<void> {
    const body: SendMessageRequest = { text, messageId, ...(images.length > 0 ? { images: images.map(uploadOf) } : {}), ...(files.length > 0 ? { files: files.map(({ name, src }) => ({ name, data: uploadOf(src).data })) } : {}) };
    const response = await unsure(post(messagesPath(id, images.length, files.length), body, AbortSignal.timeout(SEND_TIMEOUT_MS)));
    if (response.status === 404 && files.length > 0) throw new Error("サーバーが古いバージョンで、ファイルを受け取れません。サーバーを更新して再起動するか、ファイルを外して送ってください");
    if (response.status === 404 && images.length > 0) throw new Error("サーバーが古いバージョンで、画像を受け取れません。サーバーを更新して再起動するか、画像を外して送ってください");
    if (!response.ok && response.status !== 409) throw await toApiError(response);
    const result = await unsure(response.json() as Promise<SendMessageResponse>);
    if (!result.accepted) throw new Error(result.reason);
  },

  cancelMessage: async (id: string, messageId: string) =>
    (await postJson<CancelMessageResponse>(`/api/conversations/${id}/messages/${messageId}/cancel`, {})).canceled,

  async stop(id: string, scope: StopScope): Promise<boolean> {
    const body: StopRequest = { scope };
    return (await postJson<StopResponse>(`/api/conversations/${id}/stop`, body)).stopped;
  },

  retry: (id: string, seq: number) => postJson<RetryResponse>(retryPath(id), { seq } satisfies RetryRequest),

  stopJob: async (id: string, jobId: string) =>
    (await postJson<StopResponse>(`/api/conversations/${id}/jobs/${encodeURIComponent(jobId)}/stop`, {})).stopped,

  runCommand: (id: string, body: RunCommandRequest) => postJson<RunCommandResponse>(commandsPath(id), body),
  stopCommand: (id: string, commandId: string) => postJson<StopResponse>(`${commandsPath(id)}/${encodeURIComponent(commandId)}/stop`, {}),
  clearCommand: (id: string, commandId: string) => postJson<{ cleared: boolean }>(`${commandsPath(id)}/${encodeURIComponent(commandId)}/clear`, {}),

  tool: (id: string, toolId: string, signal?: AbortSignal) => get<ToolDetail>(toolPath(id, toolId), signal),

  search: (query: string, signal: AbortSignal) => postJson<SearchResponse>(SEARCH_PATH, { query } satisfies SearchRequest, signal),

  suggest: (text: string, signal: AbortSignal) => postJson<SuggestResponse>(SUGGEST_PATH, { text } satisfies SuggestRequest, signal),

  warm: (body: WarmRequest) => postJson<object>(WARM_PATH, body),

  settings: (signal?: AbortSignal) => get<SettingsView>(SETTINGS_PATH, signal),
  saveSettings: (change: SettingsChange) => postJson<SettingsView>(SETTINGS_PATH, change),

  eventsUrl: eventsPath,
};
