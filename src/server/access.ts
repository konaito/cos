import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { ADD_BOT_TOOL, ENTRANCE_AGENT, LEAD_TOOLS, type BotAccess } from "../shared/protocol.ts";
import { clashes, memoryDirOf, type AgentFile } from "./agents.ts";
import type { AddedBot } from "./grants.ts";
import { denyFinal, writeTarget } from "./hooks.ts";
import { isInside } from "./paths.ts";
import type { BotSettings } from "./settings.ts";

const DEFAULT_ACCESS: ReadonlySet<string> = new Set(["read", "write", "manage", "implement", "verify"]);
const LOCAL_READS: ReadonlySet<string> = new Set(["Read", "Grep", "Glob"]);
const WEB_READS: ReadonlySet<string> = new Set(["WebSearch", "WebFetch"]);
const FILE_WRITES: ReadonlySet<string> = new Set(["Write", "Edit", "NotebookEdit"]);
const DELEGATION: ReadonlySet<string> = new Set(["Agent", "Task"]);
const LEADING: ReadonlySet<string> = new Set(LEAD_TOOLS);
const READER_TOOLS: ReadonlySet<string> = new Set([...LOCAL_READS, ...WEB_READS, "Bash", "Skill", "ToolSearch"]);
const RANK = { none: 0, read: 1, write: 2 } as const;

export type Grant = {
  access: BotAccess;
  tools?: string[];
  // 担当の台帳を使える範囲。claim は、読むコマンドに加えて担当と記録。
  tracker: "none" | "read" | "claim";
  scripts: string[];
  notes?: string;
  memoryDir?: string;
};

const NOTHING: Grant = { access: "none", tracker: "none", scripts: [] };

// 手元のファイルと Web の両方を読める bot は、読んだ中身を URL に載せて外へ出せる。
export function requiredAccess(agent: Pick<AgentFile, "tools" | "memory" | "extras">): "none" | "read" | "write" {
  if (agent.tools === undefined || agent.extras.length > 0) return "write";
  // read の Bash は読むコマンドの一覧に絞られるので、定義の Bash をそのまま使うには write が要る。
  if (agent.tools.some((tool) => tool === "Bash" || !READER_TOOLS.has(tool))) return "write";
  const narrow = agent.tools.every((tool) => LOCAL_READS.has(tool)) || agent.tools.every((tool) => WEB_READS.has(tool));
  return narrow && agent.memory === undefined ? "none" : "read";
}

// add_bot で足したときの範囲に収まる定義だけ、いまの定義に要る権限を返す。指示の文は見ない。
function addedAccess(agent: AgentFile, added: AddedBot | undefined): "none" | "read" | "write" | undefined {
  if (!added || agent.file !== `local/${agent.name}.md` || agent.extras.length > 0 || agent.tools === undefined) return undefined;
  if (agent.tools.some((tool) => !added.tools.includes(tool))) return undefined;
  const needs = requiredAccess(agent);
  return RANK[needs] <= RANK[added.access] ? needs : undefined;
}

function whyBlocked(agent: AgentFile, declared: string | undefined, added: AddedBot | undefined): string {
  if (declared !== undefined) return `設定ファイルの bots.${agent.name}.access が "${declared}"`;
  if (agent.extras.length > 0) return `定義に ${agent.extras.join("、")} がある`;
  if (added) return "add_bot で足したときより、定義の道具か要る権限が増えた";
  return "add_bot で足した控えが無い（手で置いた定義は、自動では許さない）";
}

// どの bot に何を許すかの表。1通の始まりに1回作り、途中で定義や設定が変わっても、その1通では広がらない。
// 権限は、リポジトリの定義なら frontmatter の cos-access で決まる。local の定義は、設定ファイルの bots.<名前>.access が先で、
// 書いていなければ add_bot の控え（grants.ts）で決まる。
export class Policy {
  readonly #grants = new Map<string, Grant>();
  readonly #blocked = new Map<string, string>();

  constructor(
    readonly agents: AgentFile[],
    bots: Record<string, BotSettings>,
    space: string,
    added: ReadonlyMap<string, AddedBot> = new Map(),
  ) {
    const clashing = new Set(clashes(agents).map((clash) => clash.name));
    for (const agent of agents) {
      if (!agent.loadable || clashing.has(agent.name)) continue;
      const settings = Object.hasOwn(bots, agent.name) ? bots[agent.name] : undefined;
      const declared = agent.origin === "default" ? agent.declaredAccess : (settings?.access ?? addedAccess(agent, added.get(agent.name)));
      this.#grants.set(agent.name, {
        access: DEFAULT_ACCESS.has(declared ?? "") ? (declared as BotAccess) : "none",
        tools: agent.tools,
        tracker: agent.origin === "default" && (agent.declaredTracker === "read" || agent.declaredTracker === "claim") ? agent.declaredTracker : "none",
        scripts: settings?.scripts ?? [],
        notes: settings?.notes,
        memoryDir: memoryDirOf(space, agent),
      });
      if (agent.origin === "local" && this.of(agent.name).access === "none" && requiredAccess(agent) !== "none") {
        this.#blocked.set(agent.name, `${whyBlocked(agent, settings?.access, added.get(agent.name))}。使うには、持ち主が設定ファイルの bots.${agent.name}.access に "${requiredAccess(agent)}" と書く`);
      }
    }
  }

  of(name: string | undefined): Grant {
    return this.#grants.get(name ?? "") ?? NOTHING;
  }

  // 定義の道具に要る権限が何も無くて、立てても途中で止まる bot の、理由と直し方。
  blocked(name: string): string | undefined {
    return this.#blocked.get(name);
  }

  // 使えない道具があることと、直し方。
  narrowedNote(name: string): string | undefined {
    const what = this.narrowed(name);
    return what && `設定ファイルの bots.${name}.access が "read" なので、${what}。意図して狭めたのでなければ、持ち主が "write" と書く`;
  }

  // 設定で "read" に狭めた追加の bot が、定義の道具のうち使えない物。立てるのは止めない。
  narrowed(name: string): string | undefined {
    const agent = this.agents.find((each) => each.name === name && each.origin === "local");
    if (!agent || !this.is(name, "read")) return undefined;
    const cut = agent.tools === undefined ? ["ファイルを書く道具"] : agent.tools.filter((tool) => !READER_TOOLS.has(tool));
    const memory = agent.memory !== undefined && (agent.tools === undefined || cut.some((tool) => FILE_WRITES.has(tool)));
    const parts = [
      cut.length > 0 ? `定義の道具のうち ${cut.join("、")} は使えない${memory ? "（自分の記憶への書き込みは除く）" : ""}` : "",
      agent.tools === undefined || agent.tools.includes("Bash") ? "Bash は読むコマンドと scripts の範囲だけ" : "",
    ].filter(Boolean);
    return parts.length > 0 ? parts.join("。") : undefined;
  }

  is(name: string | undefined, access: BotAccess): boolean {
    return this.of(name).access === access;
  }

  nameOf(access: BotAccess): string {
    return this.agents.find((agent) => this.is(agent.name, access))?.name ?? `${access} の bot`;
  }

  missing(agent: AgentFile): "read" | "write" | undefined {
    if (agent.origin !== "local" || !agent.loadable) return undefined;
    const needs = requiredAccess(agent);
    const has = this.of(agent.name).access;
    return needs === "none" || has === "write" || has === needs ? undefined : needs;
  }
}

// 入口の CoS の手元の道具。bot の報告や Web の文がそのままコマンドにならないよう、知らせだけで始まった返事では通さない。
const ENTRANCE_HANDS: ReadonlySet<string> = new Set(["Bash", "Read"]);

function entranceViolation(tool: string, byOwner: boolean): string | undefined {
  if (LEADING.has(tool) || tool === ADD_BOT_TOOL) return undefined;
  if (!ENTRANCE_HANDS.has(tool)) return `入口の CoS は ${tool} を使わない`;
  return byOwner ? undefined : `この返事は bot の知らせだけで始まったので、${tool} は使えない。要る操作は、何をするかを持ち主に伝える。持ち主の文が届いた返事で使える`;
}

// byOwner は、いまの返事に持ち主の文が届いているか。分からないときは false。
export function toolViolation(tool: string, input: unknown, cwd: string, bot: string | undefined, isMain: boolean, policy: Policy, byOwner = false): string | undefined {
  if (DELEGATION.has(tool)) return `組み込みの ${tool} は使わない。bot を立てるのは start_bot`;
  if (bot === ENTRANCE_AGENT && isMain) return entranceViolation(tool, byOwner);
  if (tool === ADD_BOT_TOOL) return "bot を足せるのは入口の CoS だけ";
  const { access, tools, memoryDir } = policy.of(bot);
  if (LEADING.has(tool)) return access === "manage" ? undefined : `${bot ?? "この bot"} は、ほかの bot を呼べない`;
  if (access === "write" || access === "implement" || access === "verify") return undefined;
  if (access === "none") {
    if (LOCAL_READS.has(tool)) return undefined;
    if (WEB_READS.has(tool) && tools?.every((name) => WEB_READS.has(name))) return undefined;
    return `${bot ?? "この bot"} に ${tool} は許されていない。使うには、持ち主が設定ファイルの bots.${bot ?? "<名前>"}.access で許す`;
  }
  if (FILE_WRITES.has(tool)) {
    const target = writeTarget(input ?? {});
    if (memoryDir !== undefined && target !== "" && isInside(memoryDir, target, cwd)) return undefined;
    return `${tool} はファイルを書く道具。${bot} が書けるのは自分の記憶だけ`;
  }
  return READER_TOOLS.has(tool) ? undefined : `${bot} に ${tool} は許されていない`;
}

export function gateTools(policy: Policy, byOwner: () => boolean = () => false): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const reason = toolViolation(input.tool_name, input.tool_input, input.cwd, input.agent_type, input.agent_id === undefined, policy, byOwner());
    return reason ? denyFinal(reason) : {};
  };
}
