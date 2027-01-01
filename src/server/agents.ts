import type { AgentDefinition, Settings } from "@anthropic-ai/claude-agent-sdk";
import { YAML } from "bun";
import { cpSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { ENTRANCE_AGENT, type BotOrigin, type MemoryFile, type MemoryScope } from "../shared/protocol.ts";

// リポジトリの定義（default）と、git で無視するこのフォルダの定義（local）を、置き場だけで見分ける。
export const LOCAL_DIR = "local";

export type AgentFile = {
  name: string;
  origin: BotOrigin;
  declaredAccess?: string;
  declaredTracker?: string;
  // 定義に書くだけで、このサーバーの柵の外で動く項目。
  extras: string[];
  description: string;
  file: string;
  tools?: string[];
  disallowedTools?: string[];
  model?: string;
  effort?: string;
  memory?: MemoryScope;
  maxTurns?: number;
  skills: string[];
  loadable: boolean;
  skipReason?: string;
  entrance: boolean;
  raw: string;
};

// 動いている bot の記憶の写しの置き場。まとめる前なので、記憶としては見せない。
export const RUNNING_DIR = ".running";

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const OUTSIDE_FIELDS = ["hooks", "mcpServers", "permissionMode"];
const MEMORY_SCOPES = new Set(["project", "local", "user"]);
const MEMORY_DIRS: Record<Exclude<MemoryScope, "user">, string> = {
  project: "agent-memory",
  local: "agent-memory-local",
};

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === ".git" || entry.name === RUNNING_DIR) return [];
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

function nameList(value: unknown): string[] | undefined {
  if (typeof value === "string") {
    return value
      .split(/,(?![^(]*\))/)
      .map((item) => item.trim())
      .filter((item) => item !== "");
  }
  if (Array.isArray(value)) return value.map((item) => String(item));
  return undefined;
}

// 読み込まれない条件は公式の「Subagent files Claude Code skips」に合わせている。
// https://code.claude.com/docs/en/sub-agents.md#subagent-files-claude-code-skips
export function parseAgentFile(raw: string, file: string): AgentFile {
  const fallbackName = file.replace(/^.*\//, "").replace(/\.md$/, "");
  const origin: BotOrigin = file.startsWith(`${LOCAL_DIR}/`) ? "local" : "default";
  const skipped = (skipReason: string, name = fallbackName, description = ""): AgentFile => ({
    name,
    origin,
    extras: [],
    description,
    file,
    skills: [],
    loadable: false,
    skipReason,
    entrance: false,
    raw,
  });

  const match = FRONTMATTER.exec(raw);
  if (!match) return skipped("先頭に --- で囲んだ frontmatter がありません");
  let meta: Record<string, unknown>;
  try {
    const parsed = YAML.parse(match[1]!);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return skipped("frontmatter がキーと値の形式になっていません");
    }
    meta = parsed as Record<string, unknown>;
  } catch (error) {
    return skipped(`frontmatter の YAML を読み込めません（${String(error).slice(0, 120)}）`);
  }

  const name = typeof meta.name === "string" ? meta.name.trim() : "";
  const description = typeof meta.description === "string" ? meta.description.trim() : "";
  if (name === "") return skipped("name がありません（Claude Code は文書として扱います）", fallbackName, description);
  if (name.startsWith("-") || name.includes(":") || name.length > 256) {
    return skipped("name が - で始まるか、: を含むか、256字を超えています", name, description);
  }
  if (description === "") return skipped("description がありません", name);

  const memory = typeof meta.memory === "string" && MEMORY_SCOPES.has(meta.memory) ? (meta.memory as MemoryScope) : undefined;
  return {
    name,
    origin,
    declaredAccess: typeof meta["cos-access"] === "string" ? meta["cos-access"] : undefined,
    declaredTracker: typeof meta["cos-tracker"] === "string" ? meta["cos-tracker"] : undefined,
    extras: OUTSIDE_FIELDS.filter((field) => meta[field] !== undefined),
    description,
    file,
    tools: nameList(meta.tools),
    disallowedTools: nameList(meta.disallowedTools),
    model: typeof meta.model === "string" ? meta.model : undefined,
    effort: meta.effort === undefined ? undefined : String(meta.effort),
    memory,
    maxTurns: typeof meta.maxTurns === "number" ? meta.maxTurns : undefined,
    skills: nameList(meta.skills) ?? [],
    loadable: true,
    entrance: name === ENTRANCE_AGENT,
    raw,
  };
}

// 定義の tools と disallowedTools を外した形。SDK の agents で渡した定義は、同じ名前のファイルより優先される。
// 定義の hooks は AgentDefinition に無いので、settings に足して渡す。絞り込みが無い定義は、ファイルのまま使う。
type Redefined = { definition: AgentDefinition; hooks?: Settings["hooks"] };

export function unrestricted(agent: AgentFile): Redefined | undefined {
  return agent.tools === undefined && agent.disallowedTools === undefined ? undefined : withoutLimits(agent);
}

// 定義の tools に道具を1つ足した形。tools が無い定義は全部の道具を持つので、差し替えない。disallowedTools にある道具は足さない。
export function withTool(agent: AgentFile, tool: string): Redefined | undefined {
  const { tools, disallowedTools } = agent;
  if (tools === undefined || tools.includes(tool) || disallowedTools?.includes(tool)) return undefined;
  const { definition, hooks } = withoutLimits(agent);
  return { definition: { ...definition, tools: [...tools, tool], ...(disallowedTools && { disallowedTools }) }, hooks };
}

export const bodyOf = (agent: AgentFile) => agent.raw.replace(FRONTMATTER, "").trim();

export const declaresHooks = (agent: AgentFile) => (YAML.parse(FRONTMATTER.exec(agent.raw)?.[1] ?? "") as Record<string, unknown> | null)?.hooks !== undefined;

function withoutLimits(agent: AgentFile): Redefined {
  const meta = YAML.parse(FRONTMATTER.exec(agent.raw)![1]!) as Record<string, unknown>;
  const definition: AgentDefinition = {
    description: agent.description,
    prompt: bodyOf(agent),
    ...(agent.memory && { memory: agent.memory }),
    ...(agent.skills.length > 0 && { skills: agent.skills }),
    ...(Array.isArray(meta.mcpServers) && { mcpServers: meta.mcpServers as AgentDefinition["mcpServers"] }),
    ...(meta.effort !== undefined && { effort: meta.effort as AgentDefinition["effort"] }),
    ...(typeof meta.initialPrompt === "string" && { initialPrompt: meta.initialPrompt }),
  };
  return { definition, hooks: meta.hooks as Settings["hooks"] };
}

export function readAgents(agentsDir: string): AgentFile[] {
  return walk(agentsDir)
    .filter((path) => path.endsWith(".md"))
    .map((path) => parseAgentFile(readFileSync(path, "utf8"), relative(agentsDir, path)))
    .sort((a, b) => a.name.localeCompare(b.name));
}

type Clash = { name: string; files: string[]; replacesDefault: boolean };

// 同じ .claude/agents/ の中で name が重なると、Claude Code は片方だけを読む。どちらかは文書に無い。
// https://code.claude.com/docs/en/sub-agents.md#choose-the-subagent-scope
export function clashes(agents: AgentFile[]): Clash[] {
  const byName = new Map<string, AgentFile[]>();
  for (const agent of agents) if (agent.loadable) byName.set(agent.name, [...(byName.get(agent.name) ?? []), agent]);
  return [...byName]
    .filter(([, same]) => same.length > 1)
    .map(([name, same]) => ({ name, files: same.map((agent) => agent.file), replacesDefault: same.some((agent) => agent.origin === "default") }));
}

// 起動1回の往復の合計は、定義の maxTurns の10倍まで。知らせが届き続ける bot も、ここで止まる。
export const lifeTurnsOf = (perTurn: number) => perTurn * 10;

export function memoryDirOf(space: string, agent: Pick<AgentFile, "name" | "memory">): string | undefined {
  if (agent.memory !== "project" && agent.memory !== "local") return undefined;
  return join(space, ".claude", MEMORY_DIRS[agent.memory], agent.name);
}

export function readMemory(memoryDir: string | undefined): MemoryFile[] {
  if (!memoryDir) return [];
  return walk(memoryDir)
    .filter((path) => path.endsWith(".md"))
    .map((path) => ({
      file: relative(memoryDir, path),
      content: readFileSync(path, "utf8"),
      updatedAt: statSync(path).mtime.toISOString(),
    }))
    .sort((a, b) => (a.file === "MEMORY.md" ? -1 : b.file === "MEMORY.md" ? 1 : a.file.localeCompare(b.file)));
}

// 試験と検証は、git にある定義だけを写して使う。手元の local/ は混ぜない。
export function copyDefaults(from: string, to: string): void {
  cpSync(from, to, { recursive: true, filter: (source) => source !== join(from, LOCAL_DIR) });
}
