import { query, startup, type Options, type SDKMessage, type WarmQuery } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync } from "node:fs";
import type { Config } from "./config.ts";
import { sessionEnv } from "./env.ts";
import { floorOf } from "./floor.ts";
import { deny } from "./hooks.ts";
import { chooseProfile } from "./profile.ts";
import { MessageReducer, type Outcome } from "./reducer.ts";

export type Shape = { model: string; systemPrompt: string; refusal: string };
// 起こし終わって、あとは文を1回書くだけの呼び出し。
export type Ready = { abort: AbortController; send(prompt: string): AsyncIterable<SDKMessage> };

export type OneShot = Shape & {
  prompt: string;
  timeoutMs: number;
  signal?: AbortSignal;
  ask?: typeof query;
  ready?: Ready;
};

function unlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  const aborted = Promise.withResolvers<never>();
  const stop = () => aborted.reject(signal.reason);
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  return Promise.race([work, aborted.promise]).finally(() => signal.removeEventListener("abort", stop));
}

function optionsFor(config: Config, { model, systemPrompt, refusal }: Shape, launcher: string | undefined, abort: AbortController, onExit?: () => void): Options {
  const floor = floorOf(config);
  mkdirSync(config.space, { recursive: true });
  return {
    cwd: config.space,
    systemPrompt,
    model,
    thinking: { type: "disabled" },
    maxTurns: 1,
    // 会話の文に何が書かれていても、できることが無いようにする。
    tools: [],
    skills: [],
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: {},
    permissionMode: "dontAsk",
    hooks: { PreToolUse: [{ hooks: [async () => deny(refusal)], onFailure: "block" }] },
    // ターミナルの会話の一覧に、この呼び出しのセッションを残さない。
    persistSession: false,
    env: sessionEnv(process.env, config.camHome === undefined),
    pathToClaudeCodeExecutable: launcher,
    spawnClaudeCodeProcess: (spawning) => {
      const child = floor.processes.spawn(spawning, () => {});
      if (onExit) child.on("exit", onExit);
      return child;
    },
    abortController: abort,
  };
}

export type StandbyOptions = { start?: typeof startup; lifeMs?: number };
const STANDBY_LIFE_MS = 60_000;

type Held = { abort: AbortController; timer: ReturnType<typeof setTimeout>; warm: Promise<WarmQuery | undefined> };

// 次の1回の呼び出しのために、claude を先に起こしておく。持つのは多くて1本で、使わなければ寿命で閉じる。
export class Standby {
  #held?: Held;

  constructor(
    private readonly config: Config,
    private readonly shape: Shape,
    private readonly options: StandbyOptions = {},
  ) {}

  prepare(blocked: () => boolean = () => false): void {
    if (this.#held) return;
    const abort = new AbortController();
    const timer = setTimeout(() => this.release(), this.options.lifeMs ?? STANDBY_LIFE_MS);
    const held: Held = { abort, timer, warm: Promise.resolve(undefined) };
    this.#held = held;
    const drop = () => {
      if (this.#held === held) this.release();
    };
    held.warm = this.#start(abort, drop, blocked);
    void held.warm.then((warm) => {
      if (!warm) drop();
    });
  }

  async #start(abort: AbortController, onExit: () => void, blocked: () => boolean): Promise<WarmQuery | undefined> {
    try {
      const profile = await unlessAborted(chooseProfile(this.config, floorOf(this.config).load), abort.signal);
      // アカウントを選んでいる間に、止める状態になることがある。
      if (!profile.ok || blocked()) return undefined;
      abort.signal.throwIfAborted();
      return await (this.options.start ?? startup)({ options: optionsFor(this.config, this.shape, profile.launcher, abort, onExit) });
    } catch (error) {
      if (!abort.signal.aborted) console.error(`claude を先に起こせなかった: ${String(error)}`);
      return undefined;
    }
  }

  // 起こし終わる前に取りやめた呼び出しは、持っている物を使わずに残す。
  async take(signal?: AbortSignal): Promise<Ready | undefined> {
    const held = this.#held;
    if (!held) return undefined;
    const warm = await unlessAborted(held.warm, signal);
    if (!warm || this.#held !== held) return undefined;
    this.#held = undefined;
    clearTimeout(held.timer);
    return { abort: held.abort, send: (prompt) => warm.query(prompt) };
  }

  release(): void {
    const held = this.#held;
    if (!held) return;
    this.#held = undefined;
    clearTimeout(held.timer);
    held.abort.abort();
    void held.warm.then((warm) => warm?.close());
  }
}

// 返事とは別の1回の呼び出し。道具は持たせず、記録も残さない。
export async function askOnce(config: Config, { prompt, timeoutMs, signal, ask = query, ready, ...shape }: OneShot): Promise<Outcome | undefined> {
  let call = ready;
  if (!call) {
    const profile = await unlessAborted(chooseProfile(config, floorOf(config).load), signal);
    if (!profile.ok) return { status: "usage_limit", detail: profile.limit.message, limit: profile.limit, text: "" };
    const abort = new AbortController();
    call = { abort, send: (text) => ask({ prompt: text, options: optionsFor(config, shape, profile.launcher, abort) }) };
  }
  const { abort, send } = call;
  const stop = () => abort.abort();
  if (signal?.aborted) {
    stop();
    throw signal.reason;
  }
  signal?.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, timeoutMs);
  const reducer = new MessageReducer();
  try {
    for await (const message of send(prompt)) {
      // 利用上限と API 鍵での起動は、返事と同じ所で止める。
      if (reducer.handle(message).stop) break;
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    abort.abort();
  }
  return reducer.outcome;
}
