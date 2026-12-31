import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { BOT_MAKER, BOT_MAKER_TOOLS, ENTRANCE_AGENT, LEAD_TOOLS, type BotAccess } from "../shared/protocol.ts";
import { clashes, memoryDirOf, type AgentFile } from "./agents.ts";
import { denyFixable, writeTarget } from "./hooks.ts";
import { isInside } from "./paths.ts";
import type { BotSettings } from "./settings.ts";
import { inOwnWork } from "./workplace.ts";

const DEFAULT_ACCESS: ReadonlySet<string> = new Set(["read", "write", "manage", "implement", "verify"]);
const LOCAL_READS: ReadonlySet<string> = new Set(["Read", "Grep", "Glob"]);
const WEB_READS: ReadonlySet<string> = new Set(["WebSearch", "WebFetch"]);
const FILE_WRITES: ReadonlySet<string> = new Set(["Write", "Edit", "NotebookEdit"]);
const DELEGATION: ReadonlySet<string> = new Set(["Agent", "Task"]);
const LEADING: ReadonlySet<string> = new Set(LEAD_TOOLS);
const READER_TOOLS: ReadonlySet<string> = new Set([...LOCAL_READS, ...WEB_READS, "Bash", "Skill", "ToolSearch"]);

const ROLES: ReadonlySet<string> = new Set(["manage", "implement", "verify"]);

export type Grant = {
  access: BotAccess;
  // bot ごとの絞り込みの hook と包みを掛けるか。どの bot にも掛ける止めと柵は、これに関係なく掛かる。
  fenced: boolean;
  tools?: string[];
  // 担当の台帳を使える範囲。claim は、読むコマンドに加えて担当と記録。
  tracker: "none" | "read" | "claim";
  scripts: string[];
  notes?: string;
  memoryDir?: string;
  // 定義の cos-access: research。Web と手元を読むだけで、コマンドも動かさない。
  research?: boolean;
};

// 入口の CoS、名前が重なった定義、どれか分からない呼び出し。
const NOTHING: Grant = { access: "none", fenced: true, tracker: "none", scripts: [] };

// 調べものの役は、定義で決まる。設定では広げられない。
const researches = (agent: AgentFile) => agent.origin === "default" && agent.declaredAccess === "research";

function levelOf(agent: AgentFile, setting: BotSettings["access"]): Pick<Grant, "access" | "fenced"> {
  const declared = agent.origin === "default" && DEFAULT_ACCESS.has(agent.declaredAccess ?? "") ? (agent.declaredAccess as BotAccess) : undefined;
  if (agent.entrance) return { access: declared ?? "none", fenced: true };
  if (researches(agent)) return { access: "read", fenced: true };
  if (setting === "fenced") return { access: declared ?? (agent.origin === "local" ? "write" : "none"), fenced: true };
  return { access: declared !== undefined && ROLES.has(declared) ? declared : "write", fenced: false };
}

// どの bot に何を許すかの表。1通の始まりに1回作り、途中で定義や設定が変わっても、その1通では広がらない。
// 既定は絞り込みなし。設定の access で効くのは fenced だけで、定義の cos-access は役（manage、implement、verify）を決める。
export class Policy {
  readonly #grants = new Map<string, Grant>();

  constructor(
    readonly agents: AgentFile[],
    bots: Record<string, BotSettings>,
    readonly space: string,
  ) {
    const clashing = new Set(clashes(agents).map((clash) => clash.name));
    for (const agent of agents) {
      if (!agent.loadable || clashing.has(agent.name)) continue;
      const settings = Object.hasOwn(bots, agent.name) ? bots[agent.name] : undefined;
      this.#grants.set(agent.name, {
        ...levelOf(agent, settings?.access),
        research: researches(agent),
        tools: agent.tools,
        tracker: agent.origin === "default" && (agent.declaredTracker === "read" || agent.declaredTracker === "claim") ? agent.declaredTracker : "none",
        scripts: settings?.scripts ?? [],
        notes: settings?.notes,
        memoryDir: memoryDirOf(space, agent),
      });
    }
  }

  // bot が動いている間に足した定義を、名前が新しいものだけ足す。前からある bot の許可は変えない。
  admit(fresh: Policy): void {
    for (const agent of fresh.agents) {
      const grant = fresh.#grants.get(agent.name);
      if (!grant || agent.origin !== "local" || this.agents.some((known) => known.name === agent.name)) continue;
      this.agents.push(agent);
      this.#grants.set(agent.name, grant);
    }
  }

  of(name: string | undefined): Grant {
    return this.#grants.get(name ?? "") ?? NOTHING;
  }

  is(name: string | undefined, access: BotAccess): boolean {
    return this.of(name).access === access;
  }

  nameOf(access: BotAccess): string {
    return this.agents.find((agent) => this.is(agent.name, access))?.name ?? `${access} の bot`;
  }
}

// 入口の CoS の手元の道具。bot の報告や Web の文がそのままコマンドにならないよう、知らせだけで始まった返事では通さない。
const ENTRANCE_HANDS: ReadonlySet<string> = new Set(["Bash", "Read"]);

function entranceViolation(tool: string, byOwner: boolean): string | undefined {
  if (LEADING.has(tool)) return undefined;
  if (!ENTRANCE_HANDS.has(tool)) return `窓口の CoS は ${tool} を使えません（形を直す: start_bot で bot に任せる）`;
  return byOwner ? undefined : `この返事は bot の知らせだけで始まったので、${tool} は使えません。必要な操作は、何をするかを持ち主に伝えてください。持ち主のメッセージが届いた返事では使えます`;
}

// byOwner は、いまの返事に持ち主の文が届いているか。分からないときは false。callId は、サーバーが bot に付けた呼び出しの ID。
export function toolViolation(tool: string, input: unknown, cwd: string, bot: string | undefined, isMain: boolean, policy: Policy, byOwner = false, callId?: string): string | undefined {
  if (DELEGATION.has(tool)) return `組み込みの ${tool} は使えません。bot を起動するには start_bot を使ってください（形を直す: start_bot が無い bot は、自分の道具で進める）`;
  if (bot === ENTRANCE_AGENT && isMain) return entranceViolation(tool, byOwner);
  if (BOT_MAKER_TOOLS.includes(tool)) return bot === BOT_MAKER ? undefined : `追加した bot を追加、修正、削除、復元できるのは ${BOT_MAKER} だけです`;
  const { access, fenced, tools, memoryDir, research } = policy.of(bot);
  if (LEADING.has(tool)) return access === "manage" ? undefined : `${bot ?? "この bot"} は、ほかの bot を呼べません`;
  if (!fenced) return undefined;
  if (access === "write" || access === "implement" || access === "verify") return undefined;
  if (access === "none") {
    if (LOCAL_READS.has(tool)) return undefined;
    if (WEB_READS.has(tool) && tools?.every((name) => WEB_READS.has(name))) return undefined;
    return `${bot ?? "この bot"} に ${tool} は許可されていません。制限が掛かっていて、役割が決まっていないので、読むことしかできません`;
  }
  if (FILE_WRITES.has(tool)) {
    const target = writeTarget(input ?? {});
    if (memoryDir !== undefined && target !== "" && isInside(memoryDir, target, cwd)) return undefined;
    const reader = access === "read" && !research;
    if (reader && bot !== undefined && callId !== undefined && inOwnWork(policy.space, bot, callId, target)) return undefined;
    return `${tool} はファイルに書き込むツールです。${bot} が書けるのは${reader ? "、自分の記憶と、この呼び出し専用の作業の置き場の文書（.md、.txt、.json、.csv など。名前が . で始まるものは除く）" : "自分の記憶"}だけです`;
  }
  // Skill は、読み込むときにコマンドを動かせる。
  if (research && (tool === "Bash" || tool === "Skill")) return `${bot} は調査用の bot です。Web と手元を読むだけで、コマンドは実行できません`;
  return READER_TOOLS.has(tool) ? undefined : `${bot} に ${tool} は許可されていません`;
}

// session はこのセッションの bot。柵の無い bot の中で動くもの（skill の fork など）は、agent_type が違っても柵を掛けない。
export function gateTools(policy: Policy, session?: string, byOwner: () => boolean = () => false, callId?: string): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const bot = session !== undefined && !policy.of(session).fenced ? session : input.agent_type;
    // 置き場はセッションの bot の物。中で動く別の名前のものには渡さない。
    const own = bot === session ? callId : undefined;
    const reason = toolViolation(input.tool_name, input.tool_input, input.cwd, bot, input.agent_id === undefined, policy, byOwner(), own);
    return reason ? denyFixable(reason) : {};
  };
}
