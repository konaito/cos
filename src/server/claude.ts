import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import { ENTRANCE_AGENT, type EventBody, type RunStatus } from "../shared/protocol.ts";
import { gateTools, Policy } from "./access.ts";
import { readAgents } from "./agents.ts";
import { approvalsDir, denyApprovalsAccess } from "./approvals.ts";
import { Approvals, guardAuthority, realWorld, recordVerdict } from "./authority.ts";
import { botMaker, ownerAsked } from "./botmaker.ts";
import type { Claims } from "./claims.ts";
import type { Config } from "./config.ts";
import { assignWorkDir, botContract } from "./contract.ts";
import { denyOffListDelegation } from "./delegation.ts";
import { denyDevWorker } from "./devguard.ts";
import { sessionEnv } from "./env.ts";
import { denyAgentsDirWrites, denyPublicRepo } from "./guard.ts";
import { denyReadOnlyWrites } from "./readonly.ts";
import { MessageReducer, type Outcome } from "./reducer.ts";
import { guardMemory } from "./memory.ts";
import { InProcessBots, parallelOf } from "./parallel.ts";
import { readSettings } from "./settings.ts";
import { guardTracker } from "./trackerguard.ts";
import { withholdOutsiders } from "./trust.ts";

export type RunRequest = {
  prompt: string;
  // 持ち主が打った文と、その直前のやり取り。bot を足してよいかの根拠にする。
  asked?: { text: string; before: string };
  launcher?: string;
  resume?: string;
  claims?: Claims;
  signal?: AbortSignal;
  onEvent: (event: EventBody) => void;
  onSession?: (info: { sessionId: string; model?: string; agents: string[] }) => void;
};

export type RunResult = Outcome & { sessionId?: string; durationMs: number; progress?: string };

const STDERR_TAIL = 2000;

// 控えを捨てられなかったことを次の1通でも覚えておくため、同じ置き場には同じ実体を使う。
const approvalsByHome = new Map<string, Approvals>();

function approvalsOf(home: string): Approvals {
  const approvals = approvalsByHome.get(home) ?? new Approvals(approvalsDir(home));
  approvalsByHome.set(home, approvals);
  return approvals;
}

export function currentPolicy(config: Config): Policy {
  return new Policy(readAgents(config.agentsDir), readSettings(config.settingsFile).bots, config.space);
}

export function sessionOptions(config: Config, launcher: string | undefined, claims?: Claims, asked = false, policy = currentPolicy(config), bots = new InProcessBots(parallelOf(config), policy, claims)): Options {
  const world = realWorld(config);
  const approvals = approvalsOf(config.home);
  return {
    cwd: config.space,
    additionalDirectories: [config.agentsRoot],
    agent: ENTRANCE_AGENT,
    // 利用者の設定（user）を読むと、利用者の hook が Agent を止めることがあり、plugin の agent が委譲先に混ざる。
    settingSources: ["project"],
    settingsDelivery: "initialize",
    settings: config.bashGuard
      ? {
          hooks: {
            PreToolUse: [
              { matcher: "Bash", hooks: [{ type: "command", command: `/usr/bin/python3 ${JSON.stringify(config.bashGuard)}` }] },
            ],
          },
        }
      : undefined,
    env: sessionEnv(process.env, config.botModel, config.camHome === undefined),
    pathToClaudeCodeExecutable: launcher,
    extraArgs: { "append-subagent-system-prompt": botContract(config, config.tracker ? claims?.id : undefined) },
    disallowedTools: [`Agent(${ENTRANCE_AGENT})`],
    strictMcpConfig: true,
    mcpServers: { cos: botMaker(config, asked) },
    hooks: {
      PreToolUse: [
        { hooks: [gateTools(policy)], onFailure: "block" },
        { matcher: "Bash|Read|Write|Edit|NotebookEdit|Grep|Glob", hooks: [denyApprovalsAccess(config.home)], onFailure: "block" },
        { matcher: "Bash", hooks: [denyPublicRepo(policy, config.github)], timeout: 120, onFailure: "block" },
        { matcher: "Bash", hooks: [guardAuthority(policy, config.space, approvals, world)], timeout: 120, onFailure: "block" },
        { matcher: "Bash|WebFetch", hooks: [withholdOutsiders(world)], timeout: 120, onFailure: "block" },
        // 担当を取る CLI は gh を何回か呼ぶ。
        { matcher: "Bash", hooks: [guardTracker(policy, config.tracker, claims, world)], timeout: 200, onFailure: "block" },
        {
          matcher: "Write|Edit|NotebookEdit|Bash",
          hooks: [denyReadOnlyWrites(policy, config.tracker), denyDevWorker(policy, config.space, config.projectsDir), denyAgentsDirWrites(policy, config), guardMemory(policy, config.space)],
          onFailure: "block",
        },
        { matcher: "Agent|Task", hooks: [denyOffListDelegation(policy)], onFailure: "block" },
        // 空きを待つ間は1通の時間の内なので、hook の時間切れは1通の上限より長くする。
        { matcher: "Agent|Task", hooks: [bots.wait], timeout: config.timeoutMs / 1000 + 60, onFailure: "block" },
      ],
      PostToolUse: [{ matcher: "Agent|Task", hooks: [bots.free] }],
      PostToolUseFailure: [{ matcher: "Agent|Task", hooks: [bots.free] }],
      SubagentStart: [{ hooks: [assignWorkDir(config.space, policy, bots.begin)] }],
      SubagentStop: [{ hooks: [recordVerdict(policy, approvals), bots.end] }],
    },
    // bot は親が bypassPermissions のときだけ確認なしで動く。CoS 自身の道具は Agent と add_bot だけ。
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    maxTurns: config.maxTurns,
    includePartialMessages: true,
    forwardSubagentText: true,
    model: config.model,
    effort: config.effort,
  };
}

function formatLimit(ms: number): string {
  return ms < 60_000 ? `${Math.round(ms / 1000)}秒` : `${Math.round(ms / 60_000)}分`;
}

export async function runClaude(config: Config, request: RunRequest): Promise<RunResult> {
  const started = Date.now();
  const reducer = new MessageReducer();
  const abort = new AbortController();
  let stopReason: RunStatus | undefined;
  let stderrTail = "";

  const stop = (reason: RunStatus) => {
    stopReason ??= reason;
    abort.abort();
  };
  const timer = setTimeout(() => stop("timeout"), config.timeoutMs);
  const onOuterAbort = () => stop("aborted");
  if (request.signal?.aborted) onOuterAbort();
  request.signal?.addEventListener("abort", onOuterAbort, { once: true });

  const policy = currentPolicy(config);
  const bots = new InProcessBots(parallelOf(config), policy, request.claims);
  const options: Options = {
    ...sessionOptions(config, request.launcher, request.claims, request.asked !== undefined && ownerAsked(request.asked.text, request.asked.before), policy, bots),
    abortController: abort,
    resume: request.resume,
    stderr: (data) => {
      stderrTail = (stderrTail + data).slice(-STDERR_TAIL);
    },
  };

  let announced = false;
  try {
    if (!abort.signal.aborted) {
      for await (const message of query({ prompt: request.prompt, options })) {
        const { events, stop: shouldStop } = reducer.handle(message);
        if (!announced && reducer.sessionId) {
          announced = true;
          request.onSession?.({ sessionId: reducer.sessionId, model: reducer.model, agents: reducer.agents });
        }
        for (const event of events) request.onEvent(event);
        if (shouldStop) {
          stop(reducer.outcome?.status ?? "error");
          break;
        }
      }
    }
  } catch (error) {
    if (!reducer.outcome && !stopReason) {
      const tail = stderrTail.trim();
      reducer.fail("error", `${String(error)}${tail ? `\n${tail}` : ""}`);
    }
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener("abort", onOuterAbort);
    await bots.close();
  }

  if (stopReason === "timeout") {
    reducer.outcome = undefined;
    reducer.fail("timeout", `時間の上限（${formatLimit(config.timeoutMs)}）に達したので止めた`);
  } else if (stopReason === "aborted") {
    reducer.outcome = undefined;
    reducer.fail("aborted", "止められた");
  } else if (!reducer.outcome) {
    reducer.fail("error", `結果が届かないまま終わった${stderrTail ? `\n${stderrTail.trim()}` : ""}`);
  }

  const outcome = reducer.outcome!;
  const progress = outcome.status === "done" ? "" : reducer.progressNote();
  if (progress !== "") request.onEvent({ kind: "text", text: progress });
  if (outcome.status !== "done") {
    for (const event of reducer.closeOpenJobs(outcome.status, outcome.detail ?? "")) request.onEvent(event);
  }
  return { ...outcome, sessionId: reducer.sessionId, durationMs: Date.now() - started, progress: progress || undefined };
}
