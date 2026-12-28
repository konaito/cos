import {
  UNREACHABLE_CODE,
  type BotDetail,
  type BotSummary,
  type ConversationSummary,
  type SendMessageRequest,
  type SendMessageResponse,
  type ServerState,
} from "../../shared/protocol.ts";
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

export const api = {
  state: (signal?: AbortSignal) => get<ServerState>("/api/state", signal),
  bots: async (signal?: AbortSignal) => byRecentUse(await get<BotSummary[]>("/api/bots", signal)),
  bot: (name: string, signal?: AbortSignal) => get<BotDetail>(`/api/bots/${encodeURIComponent(name)}`, signal),
  conversations: (signal?: AbortSignal) => get<ConversationSummary[]>("/api/conversations", signal),
  conversation: (id: string, signal?: AbortSignal) => get<ConversationSummary>(`/api/conversations/${id}`, signal),

  async createConversation(): Promise<ConversationSummary> {
    const response = await post("/api/conversations", {});
    if (!response.ok) throw await toApiError(response);
    return (await response.json()) as ConversationSummary;
  },

  async send(id: string, text: string): Promise<SendMessageResponse> {
    const body: SendMessageRequest = { text };
    const response = await post(`/api/conversations/${id}/messages`, body);
    if (response.status === 202 || response.status === 409) return (await response.json()) as SendMessageResponse;
    return { accepted: false, reason: (await toApiError(response)).message };
  },

  async stop(id: string): Promise<boolean> {
    const response = await post(`/api/conversations/${id}/stop`, {});
    if (!response.ok) throw await toApiError(response);
    return ((await response.json()) as { stopped: boolean }).stopped;
  },

  eventsUrl: (id: string) => `/api/conversations/${id}/events?after=0`,
};
