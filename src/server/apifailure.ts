import type { SDKAssistantMessageError, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { redact, SECRET_PREFIX } from "./redact.ts";

type Retry = Extract<SDKMessage, { type: "system"; subtype: "api_retry" }>;
// api_error、api_error_params などは、SDK の型に無いが、諦めた返事には付いて届く（2026-12-29、2.1.358）。
type Refusal = { error?: SDKAssistantMessageError; api_error_status?: unknown; api_error_type?: unknown; api_error?: unknown; api_error_params?: { connection_code?: unknown }; request_id?: unknown };

const UNAVAILABLE = "取れていない";

export function isTransient({ error, error_status: status }: Pick<Retry, "error" | "error_status">): boolean {
  if (error === "overloaded" || error === "server_error") return true;
  return error === "unknown" && (status === null || status === 408 || status === 409 || status >= 500);
}

const code = (value: unknown) => (typeof value === "string" && /^[A-Za-z0-9_.-]{1,80}$/.test(value) && !SECRET_PREFIX.test(value) && redact(value) === value ? value : undefined);

function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}秒` : `${Math.floor(seconds / 60)}分${seconds % 60}秒`;
}

// 続けて失敗している間の、回数と届いたコード。仕事が進んだら clear する。
export class ApiFailure {
  #retries?: { count: number; since: number };
  #seen?: { category?: string; status?: number; connection?: string; type?: string; requestId?: string };

  constructor(private readonly now: () => number) {}

  retried({ attempt, error, error_status }: Retry, gaveUp: boolean): void {
    // 打ち切る知らせのやり直しは、実行されない。
    this.#retries = { count: gaveUp ? attempt - 1 : attempt, since: this.#retries?.since ?? this.now() };
    this.#seen = { category: error, status: error_status ?? undefined };
  }

  refused({ error, api_error_status, api_error_type, api_error, api_error_params, request_id }: Refusal): void {
    this.#seen = {
      // 諦めた返事の分類は、接続の失敗でも server_error になるので、やり直しで届いた分類を残す。
      category: this.#seen?.category ?? error,
      status: typeof api_error_status === "number" ? api_error_status : this.#seen?.status,
      connection: code(api_error_params?.connection_code),
      type: code(api_error_type) ?? code(api_error),
      requestId: code(request_id),
    };
  }

  clear(): void {
    this.#retries = undefined;
    this.#seen = undefined;
  }

  // 自由な文は入れないので、そのままログに書ける。
  describe(): string | undefined {
    if (!this.#seen) return undefined;
    const { category, status, connection, type, requestId } = this.#seen;
    const codes = `分類 ${category ?? UNAVAILABLE}、HTTP ${status ?? UNAVAILABLE}、接続のコード ${connection ?? UNAVAILABLE}、エラーの種類 ${type ?? UNAVAILABLE}、リクエスト ID ${requestId ?? UNAVAILABLE}`;
    if (!this.#retries) return `API のエラー: ${codes}`;
    return `API の呼び出しを${this.#retries.count}回やり直しました（最初の失敗から${duration(this.now() - this.#retries.since)}）: ${codes}`;
  }
}
