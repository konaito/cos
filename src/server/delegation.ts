import { ENTRANCE_AGENT } from "../shared/protocol.ts";
import type { Policy } from "./access.ts";
import type { AgentFile } from "./agents.ts";

// 一覧の local/* は、足した bot の全部。名前を挙げていないので、CoS からも直接呼べるまま。
const ADDED = "local/*";

// 誰が誰を立ててよいかは、マネージャーの定義の tools にある Agent(名前, …) の一覧で決める。
export function callableBots(agent: Pick<AgentFile, "tools">): string[] | undefined {
  const lists = (agent.tools ?? []).flatMap((tool) => {
    const match = /^(?:Agent|Task)\((.*)\)$/s.exec(tool);
    return match ? [match[1]!] : [];
  });
  if (lists.length === 0) return undefined;
  return lists.flatMap((list) => list.split(",").map((name) => name.trim())).filter((name) => name !== "");
}

type Caller = { agentId?: string; agentType?: string };

export function delegationViolation(caller: Caller, target: string, policy: Policy): string | undefined {
  const loadable = policy.agents.filter((agent) => agent.loadable);
  if (loadable.length === 0) return "bot の定義を読み込めません";
  if (target === "") return "どの bot を呼ぶかが書かれていません（形を直す）";
  const found = loadable.find((agent) => agent.name === target && !agent.entrance);
  if (!found) return `${target} という bot はありません`;
  if (caller.agentType === undefined) return "呼び出し元の bot が分かりません";

  if (caller.agentId === undefined && caller.agentType === ENTRANCE_AGENT) {
    const manager = loadable.find((agent) => policy.is(agent.name, "manage") && callableBots(agent)?.includes(target));
    return manager ? `${target} は ${manager.name} の下で働く bot です。CoS からは直接呼ばず、${manager.name} に依頼してください（形を直す）` : undefined;
  }
  const self = loadable.find((agent) => agent.name === caller.agentType);
  if (!self) return `呼び出し元の ${caller.agentType} の定義を読み込めません`;
  const list = policy.is(self.name, "manage") ? callableBots(self) : undefined;
  if (!list) return `${self.name} の定義に、ほかの bot を呼ぶ権限がありません`;
  if (list.includes(target) || (list.includes(ADDED) && found.origin === "local")) return undefined;
  return `${self.name} が呼んでよいのは ${list.map((name) => (name === ADDED ? "追加した bot" : name)).join("、")} だけです`;
}
