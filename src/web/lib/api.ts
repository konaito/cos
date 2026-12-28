import type { AckRequest, AttentionState } from "../../shared/attention.ts";
import {
  messagesPath,
  UNREACHABLE_CODE,
  type BotDetail,
  type BotSummary,
  type CancelMessageResponse,
  type ConversationSessions,
  type ConversationSummary,
  type ModelChoice,
  type ModelSettings,
  type SendMessageRequest,
  type SendMessageResponse,
  type ServerState,
  type StopRequest,
  type StopResponse,
  type StopScope,
} from "../../shared/protocol.ts";
import { dataUrl, uploadOf } from "./attach.ts";
import { byRecentUse } from "./bots.ts";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export class SessionExpiredError extends Error {
  constructor() {
    super("ログインの期限が切れました");
  }
}

export type ConnectionProblem = "unreachable" | "session_expired";

export function connectionProblem(reason: unknown): ConnectionProblem | undefined {
  if (reason instanceof SessionExpiredError) return "session_expired";
  if (reason instanceof TypeError) return "unreachable";
  if (reason instanceof ApiError && reason.code === UNREACHABLE_CODE) return "unreachable";
  return undefined;
}

async function toApiError(response: Response): Promise<ApiError> {
  const body = (await response.json().catch(() => undefined)) as { error?: string; code?: string } | undefined;
  return new ApiError(response.status, body?.error ?? `HTTP ${response.status}`, body?.code);
}

// Cloudflare Access のログインが切れると、API はログイン画面への転送を返す。追うと CORS で落ち、切断と見分けられない。
async function request(path: string, init: RequestInit): Promise<Response> {
  const response = await fetch(path, { ...init, redirect: "manual" });
  if (response.type === "opaqueredirect") throw new SessionExpiredError();
  return response;
}

async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await request(path, { signal, headers: { accept: "application/json" } });
  if (!response.ok) throw await toApiError(response);
  return (await response.json()) as T;
}

async function post(path: string, body: unknown): Promise<Response> {
  return request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const response = await post(path, body);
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
  chooseModel: (choice: ModelChoice) => postJson<ModelSettings>("/api/models", choice),

  createConversation: () => postJson<ConversationSummary>("/api/conversations", {}),

  // 送った画像を、入力欄に戻せる形で読み直す。
  image: async (src: string): Promise<string> => {
    if (src.startsWith("data:")) return src;
    const response = await request(src, {});
    if (!response.ok) throw await toApiError(response);
    return dataUrl(await response.blob());
  },

  async send(id: string, messageId: string, text: string, images: string[] = []): Promise<void> {
    const body: SendMessageRequest = { text, messageId, ...(images.length > 0 ? { images: images.map(uploadOf) } : {}) };
    const response = await post(messagesPath(id, images.length), body);
    if (response.status === 404 && images.length > 0) throw new Error("サーバーが古い版で、画像を受け取れません。サーバーを更新して立て直すか、画像を外して送ってください");
    if (!response.ok && response.status !== 409) throw await toApiError(response);
    const result = (await response.json()) as SendMessageResponse;
    if (!result.accepted) throw new Error(result.reason);
  },

  cancelMessage: async (id: string, messageId: string) =>
    (await postJson<CancelMessageResponse>(`/api/conversations/${id}/messages/${messageId}/cancel`, {})).canceled,

  async stop(id: string, scope: StopScope): Promise<boolean> {
    const body: StopRequest = { scope };
    return (await postJson<StopResponse>(`/api/conversations/${id}/stop`, body)).stopped;
  },

  stopJob: async (id: string, jobId: string) =>
    (await postJson<StopResponse>(`/api/conversations/${id}/jobs/${encodeURIComponent(jobId)}/stop`, {})).stopped,

  eventsUrl: (id: string) => `/api/conversations/${id}/events?after=0`,
};
