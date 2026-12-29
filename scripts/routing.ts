import { query, type HookCallback, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentPolicy, sessionOptions } from "../src/server/claude.ts";
import { entranceDesk, type Lead } from "../src/server/desk.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { chooseProfile } from "../src/server/profile.ts";
import { MessageReducer } from "../src/server/reducer.ts";
import { prepareSpace } from "../src/server/space.ts";
import { copyDefaults, readAgents } from "../src/server/agents.ts";
import { readSettings } from "../src/server/settings.ts";
import { ADD_BOT_TOOL, ENTRANCE_AGENT, START_BOT_TOOL } from "../src/shared/protocol.ts";

type Case = { id: string; prompt: string; expect: string[] | null; parallel?: boolean };
type Judgement = { parallel: boolean | null; verdict: "hit" | "miss" | "observed" };
type Outcome = Pick<Case, "id" | "prompt" | "expect"> &
  Judgement & {
    called: string[];
    reply: string;
    status: string;
    ms: number;
    model?: string;
    loaded: string[];
  };
// 選んだ bot と、それを選んだ応答の ID。同じ応答の中で出た start_bot の呼び出しは、同時に走る。
type Call = { botId: string; responseId: string };
type Runner = { config: Config; launcher: string | undefined };

const repoRoot = join(import.meta.dir, "..");
const productionAgents = join(repoRoot, ".claude", "agents");
const CONCURRENCY = Number(process.env.COS_ROUTING_CONCURRENCY ?? 4);

// production は本番の定義そのもの、decoys は紛れる bot を並べた試験用の定義で選ばせる。
function selectCases(args: string[]): { production: boolean; selected: Case[] } {
  const production = args[0] === "production";
  const only = production ? args.slice(1) : args;
  const cases = JSON.parse(readFileSync(join(repoRoot, "test", "routing", production ? "production.json" : "cases.json"), "utf8")) as Case[];
  return { production, selected: only.length > 0 ? cases.filter((item) => only.includes(item.id)) : cases };
}

function prepareConfig(production: boolean): Config {
  const root = mkdtempSync(join(tmpdir(), "cos-routing-"));
  const agentsDir = join(root, "defs", ".claude", "agents");
  mkdirSync(agentsDir, { recursive: true });
  copyDefaults(production ? productionAgents : join(repoRoot, "test", "routing", "agents"), agentsDir);
  copyFileSync(join(productionAgents, "cos.md"), join(agentsDir, "cos.md"));

  const config = loadConfig({ home: join(root, "home"), space: join(root, "home", "space"), agentsRoot: join(root, "defs"), camHome: process.env.CAM_HOME || readSettings().cam });
  config.agentsDir = agentsDir;
  config.timeoutMs = 120_000;
  prepareSpace(config, readAgents(agentsDir));
  return config;
}

async function prepareRunner(production: boolean): Promise<Runner> {
  const config = prepareConfig(production);
  const choice = await chooseProfile(config);
  if (!choice.ok) throw new Error(`利用上限で流せない: ${choice.limit.message}`);
  return { config, launcher: choice.launcher };
}

// bot は動かさない。CoS がどの bot を選んだかだけを見る。
const refuse: HookCallback = async () => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: "割り振りの試験なので動かさない。やり直さず、選んだ bot か道具の名前だけを答えて終わる",
  },
});
const never = { ok: false, text: "割り振りの試験なので動かさない" };
const idle: Lead = { start: () => never, list: () => "立てた bot はいない", tell: () => never, stop: async () => never };

function entranceOptions({ config, launcher }: Runner, abortController: AbortController): Options {
  const policy = currentPolicy(config);
  const base = sessionOptions(config, launcher, { bot: ENTRANCE_AGENT, policy, desk: entranceDesk(config, policy, idle, () => false) });
  return {
    ...base,
    abortController,
    includePartialMessages: false,
    hooks: { PreToolUse: [...(base.hooks?.PreToolUse ?? []), { matcher: `${START_BOT_TOOL}|${ADD_BOT_TOOL}`, hooks: [refuse] }] },
  };
}

function callsIn(message: SDKMessage): Call[] {
  if (message.type !== "assistant" || message.parent_tool_use_id !== null) return [];
  const responseId = message.message.id;
  return (message.message.content as { type: string; name?: string; input?: { bot?: string } }[]).flatMap((block) => {
    if (block.type !== "tool_use") return [];
    if (block.name === ADD_BOT_TOOL) return [{ botId: "add_bot", responseId }];
    return block.name === START_BOT_TOOL ? [{ botId: block.input?.bot ?? "", responseId }] : [];
  });
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

function judge({ expect, parallel: together }: Case, calls: Call[]): Judgement {
  const firstBatch = calls.filter((call) => call.responseId === calls[0]?.responseId).map((call) => call.botId);
  const parallel = together ? expect !== null && sameSet(firstBatch, expect) : null;
  if (expect === null) return { parallel, verdict: "observed" };
  const hit = sameSet(calls.map((call) => call.botId), expect) && parallel !== false;
  return { parallel, verdict: hit ? "hit" : "miss" };
}

async function runCase(runner: Runner, item: Case): Promise<Outcome> {
  const abort = new AbortController();
  const options = entranceOptions(runner, abort);
  const timer = setTimeout(() => abort.abort(), runner.config.timeoutMs);
  const reducer = new MessageReducer();
  const started = Date.now();
  const calls: Call[] = [];
  try {
    for await (const message of query({ prompt: item.prompt, options })) {
      calls.push(...callsIn(message));
      if (reducer.handle(message).stop) break;
    }
  } finally {
    clearTimeout(timer);
  }
  return {
    id: item.id,
    prompt: item.prompt,
    expect: item.expect,
    called: calls.map((call) => call.botId),
    ...judge(item, calls),
    reply: (reducer.outcome?.text ?? "").slice(0, 300),
    status: reducer.outcome?.status ?? "unknown",
    ms: Date.now() - started,
    model: reducer.model,
    loaded: reducer.agents,
  };
}

// 終わった順に返す。利用上限に当たったら、残りは流さない。
async function runAll(runner: Runner, selected: Case[]): Promise<Outcome[]> {
  const finished: Outcome[] = [];
  const queue = [...selected];
  let limited = false;
  async function worker(): Promise<void> {
    for (let item = queue.shift(); item && !limited; item = queue.shift()) {
      const outcome = await runCase(runner, item);
      finished.push(outcome);
      console.log(
        `${outcome.verdict.padEnd(8)} ${outcome.id.padEnd(18)} 見込み=${JSON.stringify(outcome.expect)} 呼んだ=${JSON.stringify(outcome.called)} ${outcome.ms}ms ${outcome.status}`,
      );
      if (outcome.status === "usage_limit") limited = true;
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return finished;
}

function summarize({ production, selected, finished, agentsDir }: { production: boolean; selected: Case[]; finished: Outcome[]; agentsDir: string }) {
  const position = ({ id }: Outcome) => selected.findIndex((item) => item.id === id);
  const outcomes = finished.toSorted((a, b) => position(a) - position(b));
  const judged = outcomes.filter((outcome) => outcome.verdict !== "observed");
  const last = finished.at(-1);
  return {
    defs: production ? "production" : "decoys",
    model: last?.model,
    medianMs: outcomes.map((outcome) => outcome.ms).sort((a, b) => a - b)[Math.floor(outcomes.length / 2)],
    runs: 1,
    loaded: last?.loaded ?? [],
    notLoaded: readAgents(agentsDir).filter((agent) => !agent.loadable).map((agent) => `${agent.name}（${agent.skipReason}）`),
    judged: judged.length,
    hits: judged.filter((outcome) => outcome.verdict === "hit").length,
    toThinBots: outcomes.flatMap((outcome) => outcome.called).filter((name) => name === "new-bot" || name === "usdc").length,
    outcomes,
  };
}

function save(summary: ReturnType<typeof summarize>): string {
  const outFile = process.env.COS_ROUTING_OUT ?? join(repoRoot, "artifacts", "routing", `routing-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  mkdirSync(join(outFile, ".."), { recursive: true });
  writeFileSync(outFile, JSON.stringify(summary, null, 2));
  return outFile;
}

const { production, selected } = selectCases(process.argv.slice(2));
const runner = await prepareRunner(production);
const finished = await runAll(runner, selected);
const summary = summarize({ production, selected, finished, agentsDir: runner.config.agentsDir });
const outFile = save(summary);
console.log(`モデル ${summary.model}、1回ずつ。読み込まれた定義 ${summary.loaded.join(", ")}`);
console.log(`読み込まれなかった定義 ${summary.notLoaded.join(", ") || "なし"}`);
console.log(`判定した ${summary.judged} 件のうち ${summary.hits} 件が見込みどおり。記録 ${outFile}`);
process.exit(summary.hits === selected.filter((item) => item.expect !== null).length ? 0 : 1);
