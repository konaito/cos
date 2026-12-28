import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { ENTRANCE_AGENT } from "../shared/protocol.ts";
import type { Policy } from "./access.ts";
import type { AgentFile } from "./agents.ts";

// Claude Code は subagent の定義に書いた Agent(種類) の一覧を無視する。
// https://code.claude.com/docs/en/sub-agents.md#restrict-which-subagents-can-be-spawned
// 一覧を定義どおりに効かせるため、hook が同じ定義を読んで、呼び元ごとに一覧の外を止める。
export function callableBots(agent: Pick<AgentFile, "tools">): string[] | undefined {
  const lists = (agent.tools ?? []).flatMap((tool) => {
    const match = /^(?:Agent|Task)\((.*)\)$/s.exec(tool);
    return match ? [match[1]!] : [];
  });
  if (lists.length === 0) return undefined;
  return lists.flatMap((list) => list.split(",").map((name) => name.trim())).filter((name) => name !== "");
}

export type Caller = { agentId?: string; agentType?: string };

export function delegationViolation(caller: Caller, target: string, policy: Policy): string | undefined {
  const loadable = policy.agents.filter((agent) => agent.loadable);
  if (loadable.length === 0) return "bot の定義が読めない";
  if (target === "") return "どの bot を呼ぶかが書かれていない";
  if (caller.agentType === undefined) return "呼び元の bot が分からない";

  if (caller.agentId === undefined && caller.agentType === ENTRANCE_AGENT) {
    const manager = loadable.find((agent) => policy.is(agent.name, "manage") && callableBots(agent)?.includes(target));
    return manager ? `${target} は ${manager.name} の下で働く bot。CoS からは直接呼ばず、${manager.name} に頼む` : undefined;
  }
  const self = loadable.find((agent) => agent.name === caller.agentType);
  if (!self) return `呼び元の ${caller.agentType} の定義が読めない`;
  const list = policy.is(self.name, "manage") ? callableBots(self) : undefined;
  if (!list) return `${self.name} の定義に、ほかの bot を呼ぶ権限が無い`;
  return list.includes(target) ? undefined : `${self.name} が呼んでよいのは ${list.join("、")} だけ`;
}

export function denyOffListDelegation(policy: Policy): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    let reason: string | undefined;
    try {
      const target = (input.tool_input as { subagent_type?: unknown } | undefined)?.subagent_type;
      reason = delegationViolation(
        { agentId: input.agent_id, agentType: input.agent_type },
        typeof target === "string" ? target : "",
        policy,
      );
    } catch (error) {
      reason = `bot の定義が読めない（${String(error).slice(0, 120)}）`;
    }
    if (!reason) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `CoS の決まりで止めた: ${reason}`,
      },
    };
  };
}
