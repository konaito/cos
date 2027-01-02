import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { BOT_MAKER, ENTRANCE_AGENT } from "../shared/protocol.ts";
import type { Policy } from "./access.ts";
import type { AgentFile } from "./agents.ts";
import { botMakerTools } from "./botmaker.ts";
import type { Config } from "./config.ts";
import { callableBots, delegationViolation } from "./delegation.ts";
import type { DeskTool } from "./runtimes/types.ts";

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

export const catalogOf = (lead: string, policy: Policy) => botsFor(lead, policy).map((bot) => `- ${bot.name}: ${bot.description}`).join("\n");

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

// claude のほかのプロバイダーは、サーバーの中の MCP を受け取れないので、道具の定義も覚えておく。
const offered = new WeakMap<McpSdkServerConfigWithInstance, SdkMcpToolDefinition<any>[]>();

function serving(tools: SdkMcpToolDefinition<any>[]): McpSdkServerConfigWithInstance {
  const desk = createSdkMcpServer({ name: "cos", alwaysLoad: true, tools });
  offered.set(desk, tools);
  return desk;
}

export function deskToolsOf(desk: McpSdkServerConfigWithInstance): DeskTool[] {
  return (offered.get(desk) ?? []).map(({ name, description, inputSchema, handler }) => {
    const shape = z.strictObject(inputSchema);
    return {
      name: `mcp__cos__${name}`,
      description,
      inputSchema: z.toJSONSchema(shape),
      accepts: (input) => shape.safeParse(input).success,
      call: async (input) => {
        const result = await handler(shape.parse(input) as never, {});
        return { text: result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"), isError: result.isError === true };
      },
    };
  });
}

const leads = new WeakMap<McpSdkServerConfigWithInstance, Lead>();

export const leadOfDesk = (desk: McpSdkServerConfigWithInstance) => leads.get(desk);

export function entranceDesk(policy: Policy, lead: Lead): McpSdkServerConfigWithInstance {
  const desk = serving(leadTools(lead, catalogOf(ENTRANCE_AGENT, policy)));
  leads.set(desk, lead);
  return desk;
}

export function managerDesk(config: Config, bot: string, policy: Policy, lead: Lead): McpSdkServerConfigWithInstance {
  const tools = leadTools(lead, catalogOf(bot, policy));
  return serving(bot === BOT_MAKER ? [...tools, ...botMakerTools(config)] : tools);
}
