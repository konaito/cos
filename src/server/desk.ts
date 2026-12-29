import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { ENTRANCE_AGENT } from "../shared/protocol.ts";
import type { Policy } from "./access.ts";
import type { AgentFile } from "./agents.ts";
import { addBotTool } from "./botmaker.ts";
import type { Config } from "./config.ts";
import { callableBots, delegationViolation } from "./delegation.ts";

export type Reply = { ok: boolean; text: string };
export type NewJob = { bot: string; title: string; prompt: string };

// bot を立てた1体（CoS かマネージャー）から見える、自分の下の bot。
export type Lead = {
  start: (job: NewJob) => Reply;
  list: () => string;
  tell: (id: string, text: string) => Reply;
  stop: (id: string) => Promise<Reply>;
};

export function botsFor(lead: string, policy: Policy): AgentFile[] {
  const caller = { agentType: lead };
  return policy.agents.filter((agent) => agent.loadable && !agent.entrance && delegationViolation(caller, agent.name, policy) === undefined);
}

export function mayLead(bot: string, policy: Policy): boolean {
  return bot === ENTRANCE_AGENT || (policy.is(bot, "manage") && policy.agents.some((agent) => agent.name === bot && callableBots(agent) !== undefined));
}

const answer = ({ ok, text }: Reply) => ({ content: [{ type: "text" as const, text }], isError: !ok });

function noteOf(policy: Policy, bot: string): string {
  const blocked = policy.blocked(bot);
  if (blocked) return `（いまは立てられない。${blocked}）`;
  const narrowed = policy.narrowedNote(bot);
  return narrowed ? `（${narrowed}）` : "";
}

export const catalogOf = (lead: string, policy: Policy) => botsFor(lead, policy)
  .map((bot) => `- ${bot.name}: ${bot.description}${noteOf(policy, bot.name)}`)
  .join("\n");

function leadTools(lead: Lead, catalog: string) {
  const id = z.string().describe("start_bot が返した ID");
  return [
    tool(
      "start_bot",
      `bot を1体立てて仕事を渡す。すぐに返り、bot は外で動き続ける。終わると知らせが届く。同じ bot を何体でも同時に立てられる。独立した仕事は、1つのメッセージの中で数だけ呼ぶ。\n\n立てられる bot:\n${catalog}`,
      {
        bot: z.string().describe("bot の名前"),
        title: z.string().describe("何の仕事かが分かる短い見出し"),
        prompt: z.string().describe("渡す仕事の全文。bot はこの会話を見ていない"),
      },
      async (job) => answer(lead.start(job)),
    ),
    tool("list_bots", "自分が立てた bot の、いまの状態と直近の動きを見る", {}, async () => answer({ ok: true, text: lead.list() })),
    tool(
      "tell_bot",
      "自分が立てた bot に追加の指示を送る。動いている bot には次の区切りで届く。終わった bot や止まった bot に送ると、それまでの続きから動き出す",
      { id, text: z.string() },
      async (input) => answer(lead.tell(input.id, input.text)),
    ),
    tool("stop_bot", "自分が立てた bot を1体止める。ほかの bot は止まらない", { id }, async (input) => answer(await lead.stop(input.id))),
  ];
}

export function entranceDesk(config: Config, policy: Policy, lead: Lead, asked: () => boolean): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({ name: "cos", alwaysLoad: true, tools: [...leadTools(lead, catalogOf(ENTRANCE_AGENT, policy)), addBotTool(config, asked)] });
}

export function managerDesk(bot: string, policy: Policy, lead: Lead): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({ name: "cos", alwaysLoad: true, tools: leadTools(lead, catalogOf(bot, policy)) });
}
