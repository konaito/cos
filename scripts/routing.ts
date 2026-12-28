import { query, type HookCallback, type Options } from "@anthropic-ai/claude-agent-sdk";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentPolicy, sessionOptions } from "../src/server/claude.ts";
import { entranceDesk, type Lead } from "../src/server/desk.ts";
import { loadConfig } from "../src/server/config.ts";
import { chooseProfile } from "../src/server/profile.ts";
import { MessageReducer } from "../src/server/reducer.ts";
import { prepareSpace } from "../src/server/space.ts";
import { copyDefaults, readAgents } from "../src/server/agents.ts";
import { readSettings } from "../src/server/settings.ts";
import { ADD_BOT_TOOL, ENTRANCE_AGENT, START_BOT_TOOL } from "../src/shared/protocol.ts";

type Case = { id: string; prompt: string; expect: string[] | null; parallel?: boolean };
type Outcome = {
  id: string;
  prompt: string;
  expect: string[] | null;
  called: string[];
  parallel: boolean | null;
  verdict: "hit" | "miss" | "observed";
  reply: string;
  status: string;
  ms: number;
};

const repoRoot = join(import.meta.dir, "..");
const args = process.argv.slice(2);
// production は本番の定義そのもの、decoys は紛れる bot を並べた試験用の定義で選ばせる。
const production = args[0] === "production";
if (production) args.shift();
const productionAgents = join(repoRoot, ".claude", "agents");
const cases = JSON.parse(readFileSync(join(repoRoot, "test", "routing", production ? "production.json" : "cases.json"), "utf8")) as Case[];
const only = args;
const CONCURRENCY = Number(process.env.COS_ROUTING_CONCURRENCY ?? 4);
const selected = only.length > 0 ? cases.filter((item) => only.includes(item.id)) : cases;

const root = mkdtempSync(join(tmpdir(), "cos-routing-"));
const agentsDir = join(root, "defs", ".claude", "agents");
mkdirSync(agentsDir, { recursive: true });
const fixtures = production ? productionAgents : join(repoRoot, "test", "routing", "agents");
copyDefaults(fixtures, agentsDir);
copyFileSync(join(productionAgents, "cos.md"), join(agentsDir, "cos.md"));

const config = loadConfig({ home: join(root, "home"), space: join(root, "home", "space"), agentsRoot: join(root, "defs"), camHome: process.env.CAM_HOME || readSettings().cam });
config.agentsDir = agentsDir;
config.timeoutMs = 120_000;
prepareSpace(config, readAgents(agentsDir));

// bot は動かさない。CoS がどの bot を選んだかだけを見る。
const refuse: HookCallback = async () => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: "割り振りの試験なので動かさない。やり直さず、選んだ bot か道具の名前だけを答えて終わる",
  },
});

const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

const choice = await chooseProfile(config);
if (!choice.ok) throw new Error(`利用上限で流せない: ${choice.limit.message}`);
const { launcher } = choice;

const never = { ok: false, text: "割り振りの試験なので動かさない" };
const idle: Lead = { start: () => never, list: () => "立てた bot はいない", tell: () => never, stop: async () => never };

async function runCase(item: Case): Promise<Outcome & { model?: string; loaded: string[] }> {
  const policy = currentPolicy(config);
  const base = sessionOptions(config, launcher, { bot: ENTRANCE_AGENT, policy, desk: entranceDesk(config, policy, idle, () => false) });
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), config.timeoutMs);
  const options: Options = {
    ...base,
    abortController: abort,
    includePartialMessages: false,
    hooks: { PreToolUse: [...(base.hooks?.PreToolUse ?? []), { matcher: `${START_BOT_TOOL}|${ADD_BOT_TOOL}`, hooks: [refuse] }] },
  };
  const reducer = new MessageReducer();
  const started = Date.now();
  const calls: { botId: string; responseId: string }[] = [];
  try {
    for await (const message of query({ prompt: item.prompt, options })) {
      if (message.type === "assistant" && message.parent_tool_use_id === null) {
        for (const block of message.message.content as { type: string; name?: string; input?: { bot?: string } }[]) {
          if (block.type === "tool_use" && block.name === ADD_BOT_TOOL) calls.push({ botId: "add_bot", responseId: message.message.id });
          if (block.type === "tool_use" && block.name === START_BOT_TOOL) {
            calls.push({ botId: block.input?.bot ?? "", responseId: message.message.id });
          }
        }
      }
      if (reducer.handle(message).stop) break;
    }
  } finally {
    clearTimeout(timer);
  }
  const called = calls.map((call) => call.botId);
  // 同じ応答の中で出た start_bot の呼び出しは、同時に走る。
  const firstBatch = calls.filter((call) => call.responseId === calls[0]?.responseId).map((call) => call.botId);
  const parallel = item.parallel ? item.expect !== null && sameSet(firstBatch, item.expect) : null;
  const verdict =
    item.expect === null ? "observed" : sameSet(called, item.expect) && (parallel === null || parallel) ? "hit" : "miss";
  return {
    id: item.id,
    prompt: item.prompt,
    expect: item.expect,
    called,
    parallel,
    verdict,
    reply: (reducer.outcome?.text ?? "").slice(0, 300),
    status: reducer.outcome?.status ?? "unknown",
    ms: Date.now() - started,
    model: reducer.model,
    loaded: reducer.agents,
  };
}

const outcomes: Outcome[] = [];
let model: string | undefined;
let loaded: string[] = [];
let limited = false;
const queue = [...selected];
async function worker(): Promise<void> {
  for (let item = queue.shift(); item && !limited; item = queue.shift()) {
    const outcome = await runCase(item);
    model = outcome.model;
    loaded = outcome.loaded;
    outcomes.push(outcome);
    console.log(
      `${outcome.verdict.padEnd(8)} ${outcome.id.padEnd(18)} 見込み=${JSON.stringify(outcome.expect)} 呼んだ=${JSON.stringify(outcome.called)} ${outcome.ms}ms ${outcome.status}`,
    );
    if (outcome.status === "usage_limit") limited = true;
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));
outcomes.sort((a, b) => selected.findIndex((item) => item.id === a.id) - selected.findIndex((item) => item.id === b.id));

const judged = outcomes.filter((outcome) => outcome.verdict !== "observed");
const hits = judged.filter((outcome) => outcome.verdict === "hit").length;
const summary = {
  defs: production ? "production" : "decoys",
  model,
  medianMs: outcomes.map((outcome) => outcome.ms).sort((a, b) => a - b)[Math.floor(outcomes.length / 2)],
  runs: 1,
  loaded,
  notLoaded: readAgents(agentsDir).filter((agent) => !agent.loadable).map((agent) => `${agent.name}（${agent.skipReason}）`),
  judged: judged.length,
  hits,
  toThinBots: outcomes.flatMap((outcome) => outcome.called).filter((name) => name === "new-bot" || name === "usdc").length,
  outcomes,
};
const outFile = process.env.COS_ROUTING_OUT ?? join(repoRoot, "artifacts", "routing", `routing-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
mkdirSync(join(outFile, ".."), { recursive: true });
writeFileSync(outFile, JSON.stringify(summary, null, 2));
console.log(`モデル ${model}、1回ずつ。読み込まれた定義 ${loaded.join(", ")}`);
console.log(`読み込まれなかった定義 ${summary.notLoaded.join(", ") || "なし"}`);
console.log(`判定した ${judged.length} 件のうち ${hits} 件が見込みどおり。記録 ${outFile}`);
process.exit(hits === selected.filter((item) => item.expect !== null).length ? 0 : 1);
