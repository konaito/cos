import { existsSync, lstatSync, mkdirSync, readdirSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readAgents, type AgentFile } from "./agents.ts";
import type { Config } from "./config.ts";
import { installConfine } from "./confine.ts";
import { workRoot } from "./workplace.ts";

type SkillLinks = { linked: string[]; missing: string[] };

const SKILL_NAME = /^[a-z0-9][a-z0-9-]*$/;

function skillSources(): string[] {
  const raw = process.env.COS_SKILL_SOURCES;
  if (raw !== undefined) return raw.split(":").filter((dir) => dir !== "");
  return [join(homedir(), ".agents", "skills"), join(homedir(), ".claude", "skills")];
}

// Claude Code は cwd から上へたどって .claude/agents/ を読み、近い方を優先する。ここにあると、リポジトリの定義が差し替わる。
export function foreignAgents(space: string, home = homedir()): string[] {
  const found: string[] = [];
  for (let dir = space; dir !== home && dirname(dir) !== dir; dir = dirname(dir)) {
    const agentsDir = join(dir, ".claude", "agents");
    found.push(...readAgents(agentsDir).map((agent) => join(agentsDir, agent.file)));
  }
  return found;
}

// bot の frontmatter の skills に名前が出たスキルだけを、作業場所の project スキルとして見せる。
// 柵を掛けた bot は本人設定（user）を読まないので、こうしないと本人のスキルを使えない。
export function prepareSpace(config: Config, agents: AgentFile[], sources: string[] = skillSources()): SkillLinks {
  mkdirSync(workRoot(config.space), { recursive: true });
  installConfine(config.home);
  const skillsDir = join(config.space, ".claude", "skills");
  mkdirSync(skillsDir, { recursive: true });

  const wanted = new Set(agents.filter((agent) => agent.loadable).flatMap((agent) => agent.skills));
  for (const entry of readdirSync(skillsDir)) {
    const path = join(skillsDir, entry);
    if (lstatSync(path).isSymbolicLink() && !wanted.has(entry)) unlinkSync(path);
  }

  const linked: string[] = [];
  const missing: string[] = [];
  for (const name of [...wanted].sort()) {
    const target = join(skillsDir, name);
    const present = (() => {
      try {
        lstatSync(target);
        return true;
      } catch {
        return false;
      }
    })();
    if (present) {
      linked.push(name);
      continue;
    }
    const source = SKILL_NAME.test(name)
      ? sources.map((dir) => join(dir, name)).find((dir) => existsSync(join(dir, "SKILL.md")))
      : undefined;
    if (!source) {
      missing.push(name);
      continue;
    }
    symlinkSync(source, target);
    linked.push(name);
  }
  return { linked, missing };
}
