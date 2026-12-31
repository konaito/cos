import { join } from "node:path";
import { Policy } from "../access.ts";
import { readAgents } from "../agents.ts";
import { mergers } from "../authority.ts";
import type { Config } from "../config.ts";
import { floorOf } from "../floor.ts";
import { readSettings } from "../settings.ts";
import { workRoot } from "../workplace.ts";
import { realWorld } from "../world.ts";
import { guardDir, guardedEnv, installGuard, unguarded } from "./install.ts";
import { serveGuard } from "./serve.ts";

const byHome = new Map<string, Record<string, string>>();

// サーバーが立ち上がるときに1回呼ぶ。git と gh の本物は、確認役を外した PATH で引く。
export function startExecGuard(config: Config, env: Record<string, string | undefined> = process.env): void {
  // 呼んだプロセスの親をたどるのに macOS の関数を使う。
  if (process.platform !== "darwin" || byHome.has(config.home)) return;
  const { PATH } = unguarded(env);
  const git = Bun.which("git", { PATH });
  const gh = Bun.which("gh", { PATH });
  if (!git || !gh) {
    console.warn("git か gh が PATH に無いので、確認役は使いません");
    return;
  }
  const policy = () => new Policy(readAgents(config.agentsDir), readSettings(config.settingsFile).bots, config.space);
  const { processes, approvals, permits } = floorOf(config);
  const world = realWorld(config);
  const server = serveGuard((pid) => processes.sessionOf(pid), {
    implements: (bot) => policy().is(bot, "implement"),
    verifies: (bot) => policy().is(bot, "verify"),
    mergers: () => mergers(policy()),
    ownRepos: config.github.ownRepos,
    visibility: async (repo) => (await world.repo(repo))?.visibility ?? "MISSING",
    workPlace: (bot) => join(workRoot(config.space), bot),
    world,
    approvals,
    permits,
  });
  byHome.set(config.home, installGuard(guardDir(config.home), { git, gh }, server.port!));
}

export function execGuardEnv(config: Config, env: Record<string, string>): Record<string, string> {
  const guard = byHome.get(config.home);
  return guard ? guardedEnv(env, guard) : env;
}
