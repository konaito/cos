import { query, type HookCallback, type McpSdkServerConfigWithInstance, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { ENTRANCE_AGENT, type EventBody, type ProviderTrouble } from "../shared/protocol.ts";
import { gateTools, Policy } from "./access.ts";
import { readAgents, unrestricted, withTool } from "./agents.ts";
import { denyApprovalsAccess } from "./approvals.ts";
import { guardAuthority } from "./authority.ts";
import { camUsageSnapshot, type CamUsageSnapshot } from "./camusage.ts";
import type { Claims } from "./claims.ts";
import type { Config, Effort } from "./config.ts";
import { CHECK, confinement, keyConfinement } from "./confine.ts";
import { denyDevWorker } from "./devguard.ts";
import { defaultModelOf } from "./models.ts";
import { sessionEnv } from "./env.ts";
import { execGuardEnv } from "./execguard/wire.ts";
import { floorOf } from "./floor.ts";
import { capRetries, denyFinal } from "./hooks.ts";
import { PAUSED, type Pause } from "./gate.ts";
import { denyAgentsDirWrites } from "./guard.ts";
import { Mail, type Letter } from "./mail.ts";
import { guardMemory } from "./memory.ts";
import { denyPublicRepo, publicRepoViolation } from "./publicguard.ts";
import { guardRelease, PERMIT_WAIT_MS, releaseKind } from "./releaseguard.ts";
import { denyReadOnlyWrites } from "./readonly.ts";
import { MessageReducer, type Outcome } from "./reducer.ts";
import { readSettings } from "./settings.ts";
import { guardSettings } from "./settingsguard.ts";
import { guardTracker, serveClaims } from "./trackerguard.ts";
import { denyUpdateAccess } from "./updateguard.ts";
import { realWorld } from "./world.ts";

export type Who = {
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
  // 画面で選んだモデルと effort。定義や環境変数の値より優先する。provider があるのは cam のほかで、claude には渡さない。
  chosen?: { provider?: string; model?: string; effort?: string };
};

export type TurnRequest = Who & {
  letters: Letter[];
  // 道具の区切りで、その間に届いた文を受け取る。
  more?: () => Letter[];
  // Claude Code が読んだと返してきた文。返事の終わりを待たずに届く。
  onRead?: (letters: Letter[]) => void;
  launcher?: string;
  // 先に起こしておいた Claude Code。使えるのは、新しい会話の CoS の返事だけ。
  warm?: Warmed;
  resume?: string;
  signal: AbortSignal;
  // サーバーの更新のために、続きから動かせる形で止める合図。
  pause?: Pause;
  onEvent: (event: EventBody) => void;
  // provider があれば、sessionId は Claude Code の物ではない。
  onSession?: (info: { sessionId: string; model?: string; agents: string[]; provider?: string }) => void;
};

// unread は、渡したが Claude Code が読む前に終わった文。
export type TurnResult = Outcome & { sessionId?: string; durationMs: number; rounds: number; made: string[]; unread: Letter[]; paused?: true; provider?: string; trouble?: ProviderTrouble };

const STDERR_TAIL = 2000;
// 止めてから、Claude Code の流れが閉じるのを待つ長さ。
const STOP_GRACE_MS = 10_000;

export function currentPolicy(config: Config): Policy {
  return new Policy(readAgents(config.agentsDir), readSettings(config.settingsFile).bots, config.space);
}

const requireKeyWall = (active: () => boolean): HookCallback => async (input) =>
  input.hook_event_name !== "PreToolUse" || active() ? {} : denyFinal("署名の鍵の保存先を閉じる仕組みが有効だと確認できないので、Bash は実行できません");

export function sessionOptions(config: Config, launcher: string | undefined, who: Who): Options {
  const { bot, id, policy, claims, desk, rules, maxTurns, chosen, byOwner } = who;
  const world = realWorld(config);
  const { approvals, permits } = floorOf(config);
  const { access, fenced, research } = policy.of(bot);
  const entrance = bot === ENTRANCE_AGENT;
  const agent = policy.agents.find((candidate) => candidate.name === bot);
  const open = !fenced && agent ? unrestricted(agent) : undefined;
  // 読むだけの bot が作業の置き場に保存できるように、定義の tools に Write を足して渡す。書ける場所は gateTools が絞る。
  const widened = fenced && !entrance && access === "read" && !research && agent ? withTool(agent, "Write") : undefined;
  const redefined = open ?? widened;
  // 入口の CoS は access が none でも Bash を持つので、包みの条件に残す。
  const confined = entrance || (fenced && ["write", "implement", "verify"].includes(access)) ? confinement(config) : undefined;
  const narrowed = !entrance && fenced && ["none", "read", "manage"].includes(access);
  const readsByBash = narrowed && access !== "none";
  const keyWall = readsByBash ? keyConfinement(config) : undefined;
  const flagHooks = {
    ...redefined?.hooks,
    ...((confined || keyWall) && { SessionStart: [...(redefined?.hooks?.SessionStart ?? []), { hooks: [{ type: "command" as const, command: CHECK }] }] }),
    ...(config.bashGuard && {
      PreToolUse: [...(redefined?.hooks?.PreToolUse ?? []), { matcher: "Bash", hooks: [{ type: "command" as const, command: `/usr/bin/python3 ${JSON.stringify(config.bashGuard)}` }] }],
    }),
  };
  // 柵の無い bot の中で動くもの（skill の fork など）は agent_type が違うので、セッションの bot の役で決める。
  const asSession = (hook: HookCallback): HookCallback => fenced ? hook : (input, toolUseId, options) => hook(input.hook_event_name === "PreToolUse" ? { ...input, agent_type: bot } : input, toolUseId, options);
  // どの bot にも掛ける4つの柵。
  const shared: NonNullable<Options["hooks"]>["PreToolUse"] = [
    { matcher: "Bash|Read|Write|Edit|NotebookEdit|Grep|Glob", hooks: [denyUpdateAccess(config.home)], onFailure: "block" },
    { matcher: "Bash", hooks: [asSession(denyPublicRepo(policy, config.github))], timeout: 120, onFailure: "block" },
    { matcher: "Bash", hooks: [asSession(guardAuthority(policy, config.space, approvals, world))], timeout: 120, onFailure: "block" },
  ];
  const fences: NonNullable<Options["hooks"]>["PreToolUse"] = [
    // 担当を取る CLI は gh を何回か呼ぶ。
    { matcher: "Bash", hooks: [guardTracker(policy, config.tracker, claims, world, id)], timeout: 200, onFailure: "block" },
    {
      matcher: "Write|Edit|NotebookEdit|Bash",
      hooks: [denyReadOnlyWrites(policy, config.tracker), denyDevWorker(policy, config.space, config.projectsDir, id), denyAgentsDirWrites(policy, config, confined?.covers), guardMemory(policy, config.space, id)],
      onFailure: "block",
    },
    ...(readsByBash ? [{ matcher: "Bash", hooks: [requireKeyWall(() => keyWall?.active() === true)], onFailure: "block" as const }] : []),
  ];
  // bot の public の作成は denyPublicRepo が断るので、許可を待たせない。入口の CoS の分は、画面の許可で通す。
  const refused = (command: string) => !entrance && publicRepoViolation(command) !== undefined;
  // 持ち主が押すのを待つので、長くする。
  const release = guardRelease(permits, PERMIT_WAIT_MS, refused, (kinds) => permits.pass(who, kinds));
  // 知らせだけで始まった返事の CoS には、許可待ちを出さずに断る。hook は並べて動くので、gateTools が断るだけでは待たされる。
  const releaseByOwner: HookCallback = async (input, toolUseId, options) =>
    entrance && !byOwner?.() && input.hook_event_name === "PreToolUse" && releaseKind(input.tool_name, input.tool_input)
      ? denyFinal("この返事は bot の知らせだけで始まったので、公開、削除、本番反映はできません")
      : release(input, toolUseId, options);
  // どの bot にも掛ける3つの止め。researcher の読むだけは access.ts の門が見る。
  const stops: NonNullable<Options["hooks"]>["PreToolUse"] = [
    { matcher: "Bash|Read|Write|Edit|NotebookEdit|Grep|Glob", hooks: [denyApprovalsAccess(config.home, { fromAbove: narrowed })], onFailure: "block" },
    { matcher: "Bash|Write|Edit|NotebookEdit", hooks: [guardSettings(config)], onFailure: "block" },
    { matcher: "Bash|mcp__.*", hooks: [releaseByOwner], timeout: PERMIT_WAIT_MS / 1000 + 30, onFailure: "block" },
  ];
  const env = { ...sessionEnv(process.env, config.camHome === undefined), ...confined?.env, ...keyWall?.env };
  // 利用者の skill が組み込みの agent を使うことがある。Agent の道具は止めたままにする。
  if (!fenced) delete env.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS;
  const denials = new Map<string, number>();
  const capped = (matchers: NonNullable<Options["hooks"]>["PreToolUse"] & object) => matchers.map((matcher) => ({ ...matcher, hooks: matcher.hooks.map((hook) => capRetries(hook, denials)) }));
  return {
    cwd: config.space,
    additionalDirectories: [config.agentsRoot],
    agent: bot,
    ...(redefined && { agents: { [bot]: redefined.definition } }),
    // 柵を掛ける bot（窓口の CoS を含む）には、利用者の設定、スキル、plugin、MCP を読ませない。
    // 利用者と plugin の hook は柵の外で動き、MCP の道具は cos の柵が知らない。
    settingSources: fenced ? ["project"] : ["user", "project", "local"],
    settingsDelivery: "initialize",
    settings: Object.keys(flagHooks).length > 0 ? { hooks: flagHooks } : undefined,
    env: execGuardEnv(config, env),
    pathToClaudeCodeExecutable: launcher,
    systemPrompt: rules === undefined ? undefined : { type: "preset", preset: "claude_code", append: rules },
    disallowedTools: ["Agent", "Task"],
    strictMcpConfig: fenced,
    mcpServers: desk ? { cos: desk } : {},
    hooks: {
      PreToolUse: capped([
        { hooks: [gateTools(policy, bot, byOwner, id)], onFailure: "block" },
        ...stops,
        ...shared,
        ...(fenced ? fences : [{ matcher: "Bash", hooks: [serveClaims(config.tracker, claims, id)], timeout: 200 }]),
      ]),
    },
    // 確認を出す相手がいないので、cos が止めるのは上の hook だけ。利用者の設定を読む bot には、その hook と deny も効く。
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    maxTurns: maxTurns ?? config.maxTurns,
    includePartialMessages: true,
    model: chosen?.model ?? (entrance ? config.model : defaultModelOf(config, agent)),
    effort: chosen ? (chosen.effort as Effort | undefined) : config.effort,
  };
}

// 1回の返事が持つ物。先に起こした分には、起こした後で結び付ける。
export type Wires = { hold: HookCallback; take: HookCallback; stderr: (data: string) => void };
export type Opened = { abort: AbortController; camUsage?: CamUsageSnapshot; query: (prompt: Mail) => AsyncIterable<SDKMessage> };
export type Warmed = { open: (wires: Wires, request: TurnRequest) => Opened | undefined };

export function turnOptions(config: Config, launcher: string | undefined, who: Who, wires: Wires, abortController: AbortController, resume?: string): { options: Options; camUsage?: CamUsageSnapshot } {
  const base = sessionOptions(config, launcher, who);
  const camUsage = camUsageSnapshot(config, launcher);
  const options: Options = {
    ...base,
    hooks: { ...base.hooks, PreToolUse: [...base.hooks!.PreToolUse!, { hooks: [wires.hold] }], PostToolUse: [{ hooks: [wires.take] }], PostToolUseFailure: [{ hooks: [wires.take] }], ...(camUsage && { UserPromptSubmit: [{ hooks: [camUsage.hook] }] }) },
    abortController,
    resume,
    spawnClaudeCodeProcess: (spawning) => floorOf(config).processes.spawn(spawning, wires.stderr, who),
  };
  return { options, camUsage };
}

// 1体を、受信箱に届いた文で1回動かす。続きは resume で同じセッションから動く。
export async function runTurn(config: Config, request: TurnRequest, { ask = query, graceMs = STOP_GRACE_MS }: { ask?: typeof query; graceMs?: number } = {}): Promise<TurnResult> {
  const started = Date.now();
  const { signal, more, pause } = request;
  if (pause?.asked.aborted && !signal.aborted) return { status: "aborted", detail: PAUSED.message, text: "", durationMs: 0, rounds: 0, made: [], unread: request.letters, paused: true };
  const reducer = new MessageReducer();
  let abort = new AbortController();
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

  const mail = new Mail(config.home);
  mail.add(request.letters);
  const holdNext: HookCallback = async () => {
    if (!pause?.asked.aborted) return {};
    pausing = true;
    // continue だけでは、この道具は動いてしまう（2026-12-29、2.1.358）。
    return {
      continue: false,
      stopReason: PAUSED.message,
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `${PAUSED.message}。この操作はまだ実行していません。続きを始める知らせが届いたら、もう一度実行してかまいません` },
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

  const wires: Wires = {
    hold: holdNext,
    take: takeMore,
    stderr: (data) => {
      stderrTail = (stderrTail + data).slice(-STDERR_TAIL);
    },
  };
  const warm = signal.aborted ? undefined : request.warm?.open(wires, request);
  if (warm) abort = warm.abort;
  const cold = warm ? undefined : turnOptions(config, request.launcher, request, wires, abort, request.resume);
  const camUsage = warm ? warm.camUsage : cold!.camUsage;
  if (signal.aborted) onStop();
  signal.addEventListener("abort", onStop, { once: true });

  let announced = false;
  let replied = false;
  let over = false;
  const consume = async () => {
    for await (const message of warm ? warm.query(mail) : ask({ prompt: mail, options: cold!.options })) {
      // 見切った後に届いた分は、終わった返事に足さない。
      if (over) return;
      const { events, stop } = reducer.handle(message);
      if (message.type === "rate_limit_event") camUsage?.observe(message.rate_limit_info);
      else camUsage?.flush();
      if (message.type === "assistant") replied = true;
      if ((message.type === "system" && message.subtype === "api_retry") || (message.type === "assistant" && message.error)) {
        if (reducer.apiError) console.warn(`${request.id ?? request.bot}: ${reducer.apiError}`);
      }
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
    camUsage?.flush();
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
    reducer.fail("aborted", paused ? PAUSED.message : "止められました");
    reducer.outcome!.usage = usage;
  } else if (!reducer.outcome) {
    reducer.fail("error", `結果が届かないまま終わりました${stderrTail ? `\n${stderrTail.trim()}` : ""}`);
  }

  reducer.settle();
  if (reducer.outcome!.status !== "done") for (const event of reducer.flushDrafts()) request.onEvent(event);

  const unread = mail.unread(reducer.read, replied, reducer.outcome!.status === "done");
  return { ...reducer.outcome!, sessionId: reducer.sessionId, durationMs: Date.now() - started, rounds: reducer.rounds, made: reducer.made, unread, ...(paused ? { paused } : {}) };
}
