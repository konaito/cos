import { homedir } from "node:os";
import { join } from "node:path";
import { Policy } from "../src/server/access.ts";
import { parseAgentFile, readAgents, type AgentFile } from "../src/server/agents.ts";
import type { Github } from "../src/server/config.ts";
import type { BotSettings, Tracker } from "../src/server/settings.ts";

export const ROOT = join(import.meta.dir, "..");
export const NOREPLY = "1+alice@users.noreply.github.com";
export const PROJECTS = join(homedir(), "projects");
export const SPACE = join(homedir(), ".cos", "space");
export const github: Github = { owner: "alice", commitEmail: NOREPLY, trusted: ["alice"], ownRepos: ["alice/cos-app"], privatePatterns: [/[\w.+-]+@private\.example/i] };
export const tracker: Tracker = { script: join(homedir(), "tracker", "scripts", "tracker.ts"), aliases: ["old.ts"], reads: ["links", "find"] };

export const defaults = readAgents(join(ROOT, ".claude", "agents")).filter((agent) => agent.origin === "default");

export const define = (name: string, fields = "", file = `${name}.md`): AgentFile => parseAgentFile(`---\nname: ${name}\ndescription: x\n${fields}\n---\n`, file);
export const local = (name: string, fields = "") => define(name, fields, `local/${name}.md`);
export const policyOf = (agents: AgentFile[], bots: Record<string, Partial<BotSettings>> = {}) =>
  new Policy(agents, Object.fromEntries(Object.entries(bots).map(([name, bot]) => [name, { scripts: [], ...bot }])), SPACE);
// 柵の試験は、持ち主が設定で柵を掛けた bot を相手にする。
export const FENCED = Object.fromEntries(defaults.map((agent) => [agent.name, { access: "fenced" as const }]));
export const policy = policyOf(defaults, FENCED);

export const signal = { signal: new AbortController().signal };
export type HookOutput = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: { command: string; timeout?: number } } };
