import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { gateTools, type Policy } from "./access.ts";
import { BotRuns } from "./botruns.ts";
import type { ClaimBoard, Claims } from "./claims.ts";
import type { Config } from "./config.ts";
import { denyOffListDelegation } from "./delegation.ts";
import { Slots } from "./slots.ts";

export type Parallel = { slots: Slots; runs: BotRuns; board: ClaimBoard };

const byHome = new Map<string, Parallel>();

// 会話をまたいで数えるので、同じ置き場のサーバーには1つだけ作る。
export function parallelOf(config: Config): Parallel {
  const known = byHome.get(config.home);
  if (known) return known;
  const made = { slots: new Slots(config.maxBots), runs: new BotRuns(config), board: new Map() };
  byHome.set(config.home, made);
  return made;
}

// 1つの query() の中で動く bot を、hook から上の部品につなぐ。
export class InProcessBots {
  readonly #slots = new Set<string>();
  readonly #bots = new Set<string>();
  readonly #closed = new AbortController();

  constructor(
    private readonly parallel: Parallel,
    private readonly policy: Policy,
    private readonly claims?: Claims,
  ) {}

  readonly begin = (id: string, bot: string): string => {
    this.#bots.add(id);
    return this.parallel.runs.begin({ id, bot }, this.policy);
  };

  readonly end: HookCallback = async (input) => {
    if (input.hook_event_name === "SubagentStop") await this.#end(input.agent_id);
    return {};
  };

  // 止める呼び出しに空きを渡すと、返す合図が来ないまま残る。
  readonly wait: HookCallback = async (input, toolUseId, options) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    for (const check of [gateTools(this.policy), denyOffListDelegation(this.policy)]) {
      const denied = await check(input, toolUseId, options);
      if (Object.keys(denied).length > 0) return denied;
    }
    const target = String((input.tool_input as { subagent_type?: unknown }).subagent_type);
    this.#slots.add(input.tool_use_id);
    await this.parallel.slots.take(input.tool_use_id, { leads: this.policy.is(target, "manage"), signal: AbortSignal.any([options.signal, this.#closed.signal]) });
    return {};
  };

  readonly free: HookCallback = async (input) => {
    if (input.hook_event_name !== "PostToolUse" && input.hook_event_name !== "PostToolUseFailure") return {};
    // ターンの上限で止まった bot では、SubagentStop が来ない。
    const ended = input.hook_event_name === "PostToolUse" ? (input.tool_response as { agentId?: unknown } | undefined)?.agentId : undefined;
    if (typeof ended === "string") await this.#end(ended);
    this.#free(input.tool_use_id);
    return {};
  };

  // 途中で止めた1通では、bot の終わりの合図が来ない。
  async close(): Promise<void> {
    this.#closed.abort(new Error("この1通はもう終わっている"));
    for (const id of [...this.#slots]) this.#free(id);
    await Promise.all([...this.#bots].map((id) => this.#end(id)));
  }

  #free(toolUseId: string): void {
    if (this.#slots.delete(toolUseId)) this.parallel.slots.free(toolUseId);
  }

  async #end(id: string): Promise<void> {
    this.#bots.delete(id);
    await this.parallel.runs.end(id);
    this.claims?.botEnded(id);
  }
}
