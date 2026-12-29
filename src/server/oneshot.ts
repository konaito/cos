import { query } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync } from "node:fs";
import type { Config } from "./config.ts";
import { sessionEnv } from "./env.ts";
import { floorOf } from "./floor.ts";
import { deny } from "./hooks.ts";
import { chooseProfile } from "./profile.ts";
import { MessageReducer, type Outcome } from "./reducer.ts";

export type OneShot = {
  model: string;
  systemPrompt: string;
  prompt: string;
  refusal: string;
  timeoutMs: number;
  signal?: AbortSignal;
  ask?: typeof query;
};

function unlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  const aborted = Promise.withResolvers<never>();
  const stop = () => aborted.reject(signal.reason);
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  return Promise.race([work, aborted.promise]).finally(() => signal.removeEventListener("abort", stop));
}

// 返事とは別の1回の呼び出し。道具は持たせず、記録も残さない。
export async function askOnce(config: Config, { model, systemPrompt, prompt, refusal, timeoutMs, signal, ask = query }: OneShot): Promise<Outcome | undefined> {
  const floor = floorOf(config);
  const profile = await unlessAborted(chooseProfile(config, floor.load), signal);
  if (!profile.ok) return { status: "usage_limit", detail: profile.limit.message, limit: profile.limit, text: "" };
  signal?.throwIfAborted();
  mkdirSync(config.space, { recursive: true });
  const abort = new AbortController();
  const stop = () => abort.abort();
  signal?.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, timeoutMs);
  const reducer = new MessageReducer();
  try {
    for await (const message of ask({
      prompt,
      options: {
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
        pathToClaudeCodeExecutable: profile.launcher,
        spawnClaudeCodeProcess: (spawning) => floor.processes.spawn(spawning, () => {}),
        abortController: abort,
      },
    })) {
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
