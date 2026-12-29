import { query, type HookCallback, type McpSdkServerConfigWithInstance, type Options, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { ENTRANCE_AGENT, type EventBody, type RunStatus } from "../shared/protocol.ts";
import { gateTools, Policy } from "./access.ts";
import { readAgents } from "./agents.ts";
import { denyApprovalsAccess } from "./approvals.ts";
import { guardAuthority } from "./authority.ts";
import type { Claims } from "./claims.ts";
import type { Config, Effort } from "./config.ts";
import { denyDevWorker } from "./devguard.ts";
import { sessionEnv } from "./env.ts";
import { floorOf } from "./floor.ts";
import { denyAgentsDirWrites } from "./guard.ts";
import { imageBlock } from "./images.ts";
import { guardMemory } from "./memory.ts";
import { denyPublicRepo } from "./publicguard.ts";
import { denyReadOnlyWrites } from "./readonly.ts";
import { MessageReducer, type Outcome } from "./reducer.ts";
import { readSettings } from "./settings.ts";
import { guardTracker } from "./trackerguard.ts";
import { denyUpdateAccess } from "./updateguard.ts";
import { withholdOutsiders } from "./trust.ts";
import { realWorld } from "./world.ts";

// 受信箱の1件。持ち主の文、bot への依頼、bot が終わった知らせのどれか。
export type Letter = { id: string; text: string; images?: string[] };
export const letter = (text: string, images?: string[]): Letter => ({ id: crypto.randomUUID(), text, ...(images?.length ? { images } : {}) });

// 画像は文の前に置く。画像だけの1通には、文の block を足さない（空の文は API が断る）。
export function contentOf(home: string, letters: Letter[]) {
  return letters.flatMap(({ text, images = [] }) => [
    ...images.map((name) => imageBlock(home, name) ?? { type: "text" as const, text: `（添えた画像 ${name} が手元に無く、渡せなかった）` }),
    ...(text === "" ? [] : [{ type: "text" as const, text }]),
  ]);
}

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
  // abort の理由は timeout か aborted。
  signal: AbortSignal;
  onEvent: (event: EventBody) => void;
  onSession?: (info: { sessionId: string; model?: string; agents: string[] }) => void;
};

// unread は、渡したが Claude Code が読む前に終わった文。
export type TurnResult = Outcome & { sessionId?: string; durationMs: number; rounds: number; made: string[]; unread: Letter[] };

const STDERR_TAIL = 2000;
// 止めてから、Claude Code の流れが閉じるのを待つ長さ。
const STOP_GRACE_MS = 10_000;

export function currentPolicy(config: Config): Policy {
  return new Policy(readAgents(config.agentsDir), readSettings(config.settingsFile).bots, config.space);
}

export function sessionOptions(config: Config, launcher: string | undefined, { bot, id, policy, claims, desk, rules, maxTurns, chosen }: Who): Options {
  const world = realWorld(config);
  const { approvals } = floorOf(config);
  const model = policy.agents.find((agent) => agent.name === bot)?.model;
  const ownModel = model === "inherit" ? undefined : model;
  const choice = bot === ENTRANCE_AGENT ? chosen : undefined;
  return {
    cwd: config.space,
    additionalDirectories: [config.agentsRoot],
    agent: bot,
    // 利用者の設定（user）を読むと、利用者の hook が道具を止めることがあり、plugin の agent と道具が混ざる。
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
    env: sessionEnv(process.env, config.camHome === undefined),
    pathToClaudeCodeExecutable: launcher,
    systemPrompt: rules === undefined ? undefined : { type: "preset", preset: "claude_code", append: rules },
    disallowedTools: ["Agent", "Task"],
    strictMcpConfig: true,
    mcpServers: desk ? { cos: desk } : {},
    hooks: {
      PreToolUse: [
        { hooks: [gateTools(policy)], onFailure: "block" },
        { matcher: "Bash|Read|Write|Edit|NotebookEdit|Grep|Glob", hooks: [denyApprovalsAccess(config.home)], onFailure: "block" },
        { matcher: "Bash|Read|Write|Edit|NotebookEdit|Grep|Glob", hooks: [denyUpdateAccess(config.home)], onFailure: "block" },
        { matcher: "Bash", hooks: [denyPublicRepo(policy, config.github)], timeout: 120, onFailure: "block" },
        { matcher: "Bash", hooks: [guardAuthority(policy, config.space, approvals, world)], timeout: 120, onFailure: "block" },
        { matcher: "Bash|WebFetch", hooks: [withholdOutsiders(world)], timeout: 120, onFailure: "block" },
        // 担当を取る CLI は gh を何回か呼ぶ。
        { matcher: "Bash", hooks: [guardTracker(policy, config.tracker, claims, world, id)], timeout: 200, onFailure: "block" },
        {
          matcher: "Write|Edit|NotebookEdit|Bash",
          hooks: [denyReadOnlyWrites(policy, config.tracker), denyDevWorker(policy, config.space, config.projectsDir, id), denyAgentsDirWrites(policy, config), guardMemory(policy, config.space, id)],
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

// 返事の間、後から文を足せる入力。
class Mail implements AsyncIterable<SDKUserMessage> {
  readonly sent: { uuid: string; letters: Letter[] }[] = [];
  #waiting: { uuid: string; letters: Letter[] }[] = [];
  #closed = false;
  #wake = () => {};

  constructor(private readonly home: string) {}

  // 同時に渡す文は1つのメッセージにまとめる。分けると、1つめだけを読んで返事を始めることがある。
  add(letters: Letter[]): void {
    if (letters.length === 0) return;
    const message = { uuid: crypto.randomUUID(), letters };
    this.sent.push(message);
    this.#waiting.push(message);
    this.#wake();
  }

  close(): void {
    this.#closed = true;
    this.#wake();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      const next = this.#waiting.shift();
      if (next) yield { type: "user", uuid: next.uuid, message: { role: "user", content: contentOf(this.home, next.letters) }, parent_tool_use_id: null } as SDKUserMessage;
      else if (this.#closed) return;
      else await new Promise<void>((resolve) => { this.#wake = resolve; });
    }
  }
}

// 1体を、受信箱に届いた文で1回動かす。続きは resume で同じセッションから動く。
export async function runTurn(config: Config, request: TurnRequest, { ask = query, graceMs = STOP_GRACE_MS }: { ask?: typeof query; graceMs?: number } = {}): Promise<TurnResult> {
  const started = Date.now();
  const { signal, more } = request;
  const reducer = new MessageReducer();
  const abort = new AbortController();
  const onStop = () => abort.abort();
  let stopped = false;
  let stderrTail = "";
  if (signal.aborted) onStop();
  signal.addEventListener("abort", onStop, { once: true });

  const mail = new Mail(config.home);
  mail.add(request.letters);
  const takeMore: HookCallback = async () => {
    if (more && !signal.aborted) mail.add(more());
    return {};
  };

  const base = sessionOptions(config, request.launcher, request);
  const options: Options = {
    ...base,
    hooks: { ...base.hooks, PostToolUse: [{ hooks: [takeMore] }], PostToolUseFailure: [{ hooks: [takeMore] }] },
    abortController: abort,
    resume: request.resume,
    spawnClaudeCodeProcess: (spawning) => floorOf(config).processes.spawn(spawning, (data) => {
      stderrTail = (stderrTail + data).slice(-STDERR_TAIL);
    }),
  };

  let announced = false;
  let replied = false;
  let over = false;
  const noted = new Set<string>();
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
      const read = mail.sent.filter(({ uuid }) => reducer.read.has(uuid) && !noted.has(uuid));
      if (read.length > 0) {
        for (const { uuid } of read) noted.add(uuid);
        request.onRead?.(read.flatMap(({ letters }) => letters));
      }
      for (const event of events) request.onEvent(event);
      if (stop) {
        stopped = true;
        abort.abort();
        break;
      }
      if (message.type === "result" && mail.sent.every(({ uuid }) => reducer.read.size === 0 || reducer.read.has(uuid))) mail.close();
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
    if (!signal.aborted && !stopped && (!reducer.outcome || reducer.outcome.status === "done")) {
      const tail = stderrTail.trim();
      reducer.fail("error", `${String(error)}${tail ? `\n${tail}` : ""}`);
    }
  } finally {
    over = true;
    clearTimeout(grace);
    abort.signal.removeEventListener("abort", giveUpLater);
    mail.close();
    signal.removeEventListener("abort", onStop);
  }

  if (signal.aborted) {
    const status: RunStatus = signal.reason === "timeout" ? "timeout" : "aborted";
    const usage = reducer.outcome?.usage;
    reducer.outcome = undefined;
    reducer.fail(status, status === "timeout" ? "時間の上限に達したので止めた" : "止められた");
    reducer.outcome!.usage = usage;
  } else if (!reducer.outcome) {
    reducer.fail("error", `結果が届かないまま終わった${stderrTail ? `\n${stderrTail.trim()}` : ""}`);
  }

  reducer.settle();
  if (reducer.outcome!.status !== "done") for (const event of reducer.flushDrafts()) request.onEvent(event);

  // 読んだ印は、読んだ直後の出来事と結果に付いて届く。途中で止まって印が無いときは、途中で足した文を読まれていないと見なす。消えるより、2回届くほうがよい。
  const wasRead = (uuid: string, index: number) => (reducer.read.size > 0 ? reducer.read.has(uuid) : replied && (index === 0 || reducer.outcome?.status === "done"));
  const unread = mail.sent.filter(({ uuid }, index) => !wasRead(uuid, index)).flatMap(({ letters }) => letters);
  return { ...reducer.outcome!, sessionId: reducer.sessionId, durationMs: Date.now() - started, rounds: reducer.rounds, made: reducer.made, unread };
}
