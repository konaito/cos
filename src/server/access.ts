import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { ADD_BOT_TOOL, ENTRANCE_AGENT, LEAD_TOOLS, type BotAccess } from "../shared/protocol.ts";
import { clashes, memoryDirOf, type AgentFile } from "./agents.ts";
import { isInside } from "./guard.ts";
import type { BotSettings } from "./settings.ts";

const DEFAULT_ACCESS: ReadonlySet<string> = new Set(["read", "write", "manage", "implement", "verify"]);
const LOCAL_READS: ReadonlySet<string> = new Set(["Read", "Grep", "Glob"]);
const WEB_READS: ReadonlySet<string> = new Set(["WebSearch", "WebFetch"]);
const FILE_WRITES: ReadonlySet<string> = new Set(["Write", "Edit", "NotebookEdit"]);
const DELEGATION: ReadonlySet<string> = new Set(["Agent", "Task"]);
const LEADING: ReadonlySet<string> = new Set(LEAD_TOOLS);
const READER_TOOLS: ReadonlySet<string> = new Set([...LOCAL_READS, ...WEB_READS, "Bash", "Skill", "ToolSearch"]);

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
  if (agent.tools.some((tool) => !READER_TOOLS.has(tool))) return "write";
  const narrow = agent.tools.every((tool) => LOCAL_READS.has(tool)) || agent.tools.every((tool) => WEB_READS.has(tool));
  return narrow && agent.memory === undefined ? "none" : "read";
}

// どの bot に何を許すかの表。1通の始まりに1回作り、途中で定義や設定が変わっても、その1通では広がらない。
// 権限は、リポジトリの定義なら frontmatter の cos-access、local の定義なら設定ファイルの bots.<名前>.access だけで決まる。
export class Policy {
  readonly #grants = new Map<string, Grant>();

  constructor(
    readonly agents: AgentFile[],
    bots: Record<string, BotSettings>,
    space: string,
  ) {
    const clashing = new Set(clashes(agents).map((clash) => clash.name));
    for (const agent of agents) {
      if (!agent.loadable || clashing.has(agent.name)) continue;
      const settings = Object.hasOwn(bots, agent.name) ? bots[agent.name] : undefined;
      const declared = agent.origin === "default" ? agent.declaredAccess : settings?.access;
      this.#grants.set(agent.name, {
        access: DEFAULT_ACCESS.has(declared ?? "") ? (declared as BotAccess) : "none",
        tools: agent.tools,
        tracker: agent.origin === "default" && (agent.declaredTracker === "read" || agent.declaredTracker === "claim") ? agent.declaredTracker : "none",
        scripts: settings?.scripts ?? [],
        notes: settings?.notes,
        memoryDir: memoryDirOf(space, agent),
      });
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

  missing(agent: AgentFile): "read" | "write" | undefined {
    if (agent.origin !== "local" || !agent.loadable) return undefined;
    const needs = requiredAccess(agent);
    const has = this.of(agent.name).access;
    return needs === "none" || has === "write" || has === needs ? undefined : needs;
  }
}

export function toolViolation(tool: string, input: unknown, cwd: string, bot: string | undefined, isMain: boolean, policy: Policy): string | undefined {
  if (DELEGATION.has(tool)) return `組み込みの ${tool} は使わない。bot を立てるのは start_bot`;
  if (bot === ENTRANCE_AGENT && isMain) return LEADING.has(tool) || tool === ADD_BOT_TOOL ? undefined : `入口の CoS は ${tool} を使わない`;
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
    const { file_path, notebook_path } = (input ?? {}) as { file_path?: unknown; notebook_path?: unknown };
    const target = String(file_path ?? notebook_path ?? "");
    if (memoryDir !== undefined && target !== "" && isInside(memoryDir, target, cwd)) return undefined;
    return `${tool} はファイルを書く道具。${bot} が書けるのは自分の記憶だけ`;
  }
  return READER_TOOLS.has(tool) ? undefined : `${bot} に ${tool} は許されていない`;
}

export function gateTools(policy: Policy): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const reason = toolViolation(input.tool_name, input.tool_input, input.cwd, input.agent_type, input.agent_id === undefined, policy);
    if (!reason) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `CoS の決まりで止めた: ${reason}。別の書き方で回避せず、できなかったこととして報告する`,
      },
    };
  };
}
