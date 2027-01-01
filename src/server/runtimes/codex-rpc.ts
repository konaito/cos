// codex app-server の JSON-RPC。1行1件の JSON を標準入出力で話す。
import type { SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";

const CALL_TIMEOUT_MS = 60_000;

type Message = { id?: number | string; method?: string; params?: any; result?: any; error?: { message?: string } };

export type Rpc = {
  call: (method: string, params?: unknown) => Promise<any>;
  initialize: () => Promise<void>;
  onNotification: (listener: (method: string, params: any) => void) => void;
  // codex からの要求。undefined を返すと、断る。
  onRequest: (handler: (method: string, params: any) => Promise<unknown> | undefined) => void;
  // 出力が閉じたら解決する。
  closed: Promise<void>;
};

export function connect(child: SpawnedProcess, { timeoutMs = CALL_TIMEOUT_MS } = {}): Rpc {
  const waiting = new Map<number, PromiseWithResolvers<any>>();
  const listeners: ((method: string, params: any) => void)[] = [];
  let handler: (method: string, params: any) => Promise<unknown> | undefined = () => undefined;
  const closed = Promise.withResolvers<void>();
  let next = 0;
  let over = false;

  const write = (message: object) => {
    if (!over) child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  const end = (reason: string) => {
    if (over) return;
    over = true;
    for (const each of waiting.values()) each.reject(new Error(reason));
    waiting.clear();
    closed.resolve();
  };
  const answer = async (id: number | string, method: string, params: unknown) => {
    try {
      const result = await handler(method, params);
      write(result === undefined ? { id, error: { code: -32601, message: "CoS は、この要求に応じません" } } : { id, result });
    } catch (error) {
      write({ id, error: { code: -32603, message: String(error).slice(0, 200) } });
    }
  };
  const receive = (line: string) => {
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      return;
    }
    if (message.method !== undefined) {
      if (message.id !== undefined) void answer(message.id, message.method, message.params);
      else for (const listener of listeners) listener(message.method, message.params);
      return;
    }
    const pending = waiting.get(Number(message.id));
    waiting.delete(Number(message.id));
    if (message.error) pending?.reject(new Error(message.error.message ?? "codex が失敗を返しました"));
    else pending?.resolve(message.result);
  };

  const decoder = new TextDecoder();
  let buffer = "";
  child.stdout.on("data", (data: Buffer) => {
    buffer += decoder.decode(data, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) receive(line);
  });
  child.stdout.on("end", () => end("codex が終了しました"));
  child.stdin.on("error", () => end("codex に書き込めません"));
  child.on("exit", () => end("codex が終了しました"));
  child.on("error", (error) => end(`codex を起動できません（${error.message}）`));

  const call: Rpc["call"] = async (method, params) => {
    if (over) throw new Error("codex が終了しました");
    const id = ++next;
    const pending = Promise.withResolvers<any>();
    waiting.set(id, pending);
    const timer = setTimeout(() => pending.reject(new Error(`codex の ${method} が時間内に返りません`)), timeoutMs);
    write({ id, method, params });
    try {
      return await pending.promise;
    } finally {
      clearTimeout(timer);
      waiting.delete(id);
    }
  };

  return {
    call,
    async initialize() {
      await call("initialize", { clientInfo: { name: "cos", title: "CoS", version: "1" }, capabilities: { experimentalApi: true, requestAttestation: false } });
      write({ method: "initialized" });
    },
    onNotification: (listener) => void listeners.push(listener),
    onRequest: (next) => void (handler = next),
    closed: closed.promise,
  };
}
