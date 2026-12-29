import { query, type HookCallback, type McpSdkServerConfigWithInstance, type Options } from "@anthropic-ai/claude-agent-sdk";
import { ENTRANCE_AGENT, type EventBody } from "../shared/protocol.ts";
import { gateTools, Policy } from "./access.ts";
import { readAgents } from "./agents.ts";
import { denyApprovalsAccess, denyKeptDir } from "./approvals.ts";
import { guardAuthority } from "./authority.ts";
import type { Claims } from "./claims.ts";
import type { Config, Effort } from "./config.ts";
import { CHECK, confinement } from "./confine.ts";
import { denyDevWorker } from "./devguard.ts";
import { sessionEnv } from "./env.ts";
import { floorOf } from "./floor.ts";
import { grantsDir, readGrants } from "./grants.ts";
import { PAUSED, type Pause } from "./gate.ts";
import { denyAgentsDirWrites } from "./guard.ts";
import { Mail, type Letter } from "./mail.ts";
import { guardMemory } from "./memory.ts";
import { denyPublicRepo } from "./publicguard.ts";
import { denyReadOnlyWrites } from "./readonly.ts";
import { MessageReducer, type Outcome } from "./reducer.ts";
import { readSettings } from "./settings.ts";
import { guardTracker } from "./trackerguard.ts";
import { denyUpdateAccess } from "./updateguard.ts";
import { withholdOutsiders } from "./trust.ts";
import { realWorld } from "./world.ts";

type Who = {
  // 定義の name。
  bot: string;
  // bot 1体ごとの ID。入口の CoS には無い。
  id?: string;
  policy: Policy;
  claims?: Claims;
  desk?: McpSdkServerConfigWithInstance;
  // 定義の文の後ろに足す、共通の決まりと置き場。
  rules?: string;
  maxTurns?: number;
  // 入口の CoS の返事に、持ち主の文が届いているか。道具を使うたびに読む。
  byOwner?: () => boolean;
  // 画面で選んだモデルと effort。入口の CoS にだけ使う。
  chosen?: { model?: string; effort?: Effort };
};

export type TurnRequest = Who & {
  letters: Letter[];
  // 道具の区切りで、その間に届いた文を受け取る。
  more?: () => Letter[];
  // Claude Code が読んだと返してきた文。返事の終わりを待たずに届く。
  onRead?: (letters: Letter[]) => void;
  launcher?: string;
  resume?: string;
  signal: AbortSignal;
  // サーバーの更新のために、続きから動かせる形で止める合図。
  pause?: Pause;
  onEvent: (event: EventBody) => void;
  onSession?: (info: { sessionId: string; model?: string; agents: string[] }) => void;
};

// unread は、渡したが Claude Code が読む前に終わった文。
export type TurnResult = Outcome & { sessionId?: string; durationMs: number; rounds: number; made: string[]; unread: Letter[]; paused?: true };

const STDERR_TAIL = 2000;
// 止めてから、Claude Code の流れが閉じるのを待つ長さ。
const STOP_GRACE_MS = 10_000;

export function currentPolicy(config: Config): Policy {
  return new Policy(readAgents(config.agentsDir), readSettings(config.settingsFile).bots, config.space, readGrants(config.home));
}

export function sessionOptions(config: Config, launcher: string | undefined, { bot, id, policy, claims, desk, rules, maxTurns, chosen, byOwner }: Who): Options {
  const world = realWorld(config);
  const { approvals } = floorOf(config);
  const model = policy.agents.find((agent) => agent.name === bot)?.model;
  const ownModel = model === "inherit" ? undefined : model;
  const choice = bot === ENTRANCE_AGENT ? chosen : undefined;
  const confined = bot === ENTRANCE_AGENT || ["write", "implement", "verify"].includes(policy.of(bot).access) ? confinement(config) : undefined;
  const shellHooks = {
    ...(confined && { SessionStart: [{ hooks: [{ type: "command" as const, command: CHECK }] }] }),
    ...(config.bashGuard && {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command" as const, command: `/usr/bin/python3 ${JSON.stringify(config.bashGuard)}` }] }],
    }),
  };
  return {
    cwd: config.space,
    additionalDirectories: [config.agentsRoot],
    agent: bot,
    // 利用者の設定（user）を読むと、利用者の hook が道具を止めることがあり、plugin の agent と道具が混ざる。
    settingSources: ["project"],
    settingsDelivery: "initialize",
    settings: Object.keys(shellHooks).length > 0 ? { hooks: shellHooks } : undefined,
    env: { ...sessionEnv(process.env, config.camHome === undefined), ...confined?.env },
    pathToClaudeCodeExecutable: launcher,
    systemPrompt: rules === undefined ? undefined : { type: "preset", preset: "claude_code", append: rules },
    disallowedTools: ["Agent", "Task"],
    strictMcpConfig: true,
    mcpServers: desk ? { cos: desk } : {},
    hooks: {
      PreToolUse: [
        { hooks: [gateTools(policy, byOwner)], onFailure: "block" },
        { matcher: "Bash|Read|Write|Edit|NotebookEdit|Grep|Glob", hooks: [denyApprovalsAccess(config.home)], onFailure: "block" },
        { matcher: "Bash|Read|Write|Edit|NotebookEdit|Grep|Glob", hooks: [denyKeptDir(grantsDir(config.home), "足した bot の許可の控え")], onFailure: "block" },
        { matcher: "Bash|Read|Write|Edit|NotebookEdit|Grep|Glob", hooks: [denyUpdateAccess(config.home)], onFailure: "block" },
        { matcher: "Bash", hooks: [denyPublicRepo(policy, config.github)], timeout: 120, onFailure: "block" },
        { matcher: "Bash", hooks: [guardAuthority(policy, config.space, approvals, world)], timeout: 120, onFailure: "block" },
        { matcher: "Bash|WebFetch", hooks: [withholdOutsiders(world)], timeout: 120, onFailure: "block" },
        // 担当を取る CLI は gh を何回か呼ぶ。
        { matcher: "Bash", hooks: [guardTracker(policy, config.tracker, claims, world, id)], timeout: 200, onFailure: "block" },
        {
          matcher: "Write|Edit|NotebookEdit|Bash",
          hooks: [denyReadOnlyWrites(policy, config.tracker), denyDevWorker(policy, config.space, config.projectsDir, id), denyAgentsDirWrites(policy, config, confined?.covers), guardMemory(policy, config.space, id)],
          onFailure: "block",
        },
      ],
    },
    // 確認を出す相手がいないので、止めるのは上の hook だけで行う。
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    maxTurns: maxTurns ?? config.maxTurns,
    includePartialMessages: true,
    model: bot === ENTRANCE_AGENT ? (choice?.model ?? config.model) : (config.botModel ?? ownModel ?? config.model),
    effort: choice ? choice.effort : config.effort,
  };
}

// 1体を、受信箱に届いた文で1回動かす。続きは resume で同じセッションから動く。
export async function runTurn(config: Config, request: TurnRequest, { ask = query, graceMs = STOP_GRACE_MS }: { ask?: typeof query; graceMs?: number } = {}): Promise<TurnResult> {
  const started = Date.now();
  const { signal, more, pause } = request;
  if (pause?.asked.aborted && !signal.aborted) return { status: "aborted", detail: PAUSED.message, text: "", durationMs: 0, rounds: 0, made: [], unread: request.letters, paused: true };
  const reducer = new MessageReducer();
  const abort = new AbortController();
  const onStop = () => abort.abort();
  let stopped = false;
  // 道具の区切りで番を終えさせたか、更新のために打ち切ったか。
  let pausing = false;
  const onCut = () => {
    pausing = true;
    abort.abort();
  };
  pause?.cut.addEventListener("abort", onCut, { once: true });
  let stderrTail = "";
  if (signal.aborted) onStop();
  signal.addEventListener("abort", onStop, { once: true });

  const mail = new Mail(config.home);
  mail.add(request.letters);
  const holdNext: HookCallback = async () => {
    if (!pause?.asked.aborted) return {};
    pausing = true;
    // continue だけでは、この道具は動いてしまう（2026-12-29、2.1.358）。
    return {
      continue: false,
      stopReason: PAUSED.message,
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `${PAUSED.message}ので、この操作はまだ動かしていない。続きを始める知らせが届いたら、もう一度行ってよい` },
    };
  };
  const takeMore: HookCallback = async () => {
    if (pause?.asked.aborted) {
      pausing = true;
      return { continue: false, stopReason: PAUSED.message };
    }
    if (more && !signal.aborted) mail.add(more());
    return {};
  };

  const base = sessionOptions(config, request.launcher, request);
  const options: Options = {
    ...base,
    hooks: { ...base.hooks, PreToolUse: [...base.hooks!.PreToolUse!, { hooks: [holdNext] }], PostToolUse: [{ hooks: [takeMore] }], PostToolUseFailure: [{ hooks: [takeMore] }] },
    abortController: abort,
    resume: request.resume,
    spawnClaudeCodeProcess: (spawning) => floorOf(config).processes.spawn(spawning, (data) => {
      stderrTail = (stderrTail + data).slice(-STDERR_TAIL);
    }),
  };

  let announced = false;
  let replied = false;
  let over = false;
  const consume = async () => {
    for await (const message of ask({ prompt: mail, options })) {
      // 見切った後に届いた分は、終わった返事に足さない。
      if (over) return;
      const { events, stop } = reducer.handle(message);
      if (message.type === "assistant") replied = true;
      if (!announced && reducer.sessionId) {
        announced = true;
        request.onSession?.({ sessionId: reducer.sessionId, model: reducer.model, agents: reducer.agents });
      }
      const read = mail.newlyRead(reducer.read);
      if (read.length > 0) request.onRead?.(read);
      for (const event of events) request.onEvent(event);
      if (stop) {
        stopped = true;
        abort.abort();
        break;
      }
      if (message.type === "result" && pausing) break;
      if (message.type === "result" && mail.allRead(reducer.read)) mail.close();
    }
  };
  // 止めても流れが閉じないと、返事も bot も終わらなくなるので、少し待って見切る。
  const gaveUp = Promise.withResolvers<void>();
  let grace: ReturnType<typeof setTimeout> | undefined;
  const giveUpLater = () => {
    grace = setTimeout(gaveUp.resolve, graceMs);
  };
  try {
    if (!abort.signal.aborted) {
      abort.signal.addEventListener("abort", giveUpLater, { once: true });
      await Promise.race([consume(), gaveUp.promise]);
    }
  } catch (error) {
    if (!signal.aborted && !stopped && !pausing && (!reducer.outcome || reducer.outcome.status === "done")) {
      const tail = stderrTail.trim();
      reducer.fail("error", `${String(error)}${tail ? `\n${tail}` : ""}`);
    }
  } finally {
    over = true;
    clearTimeout(grace);
    abort.signal.removeEventListener("abort", giveUpLater);
    mail.close();
    signal.removeEventListener("abort", onStop);
    pause?.cut.removeEventListener("abort", onCut);
  }

  // 合図の後でも、最後まで終えた返事と、利用上限で止まった返事は、そのままの結果にする。
  const paused = pausing && !signal.aborted && !stopped && reducer.outcome?.status !== "done" && reducer.outcome?.status !== "usage_limit";
  if (signal.aborted || paused) {
    const usage = reducer.outcome?.usage;
    reducer.outcome = undefined;
    reducer.fail("aborted", paused ? PAUSED.message : "止められた");
    reducer.outcome!.usage = usage;
  } else if (!reducer.outcome) {
    reducer.fail("error", `結果が届かないまま終わった${stderrTail ? `\n${stderrTail.trim()}` : ""}`);
  }

  reducer.settle();
  if (reducer.outcome!.status !== "done") for (const event of reducer.flushDrafts()) request.onEvent(event);

  const unread = mail.unread(reducer.read, replied, reducer.outcome!.status === "done");
  return { ...reducer.outcome!, sessionId: reducer.sessionId, durationMs: Date.now() - started, rounds: reducer.rounds, made: reducer.made, unread, ...(paused ? { paused } : {}) };
}
