import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Effort } from "../shared/protocol.ts";
import { cosHome, readSettings, settingsPath, type Settings, type Tracker } from "./settings.ts";

function intEnv<F extends number | undefined>(name: string, fallback: F): number | F {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} は正の数で指定する（いまの値: ${raw}）`);
  return n;
}

function listEnv(name: string): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

export type { Effort };

// owner と commitEmail が無い間は、GitHub に書く操作を全部止める。
export type Github = {
  owner?: string;
  commitEmail?: string;
  trusted: string[];
  ownRepos: string[];
  privatePatterns: RegExp[];
};

export type Config = {
  home: string;
  space: string;
  repoRoot: string;
  agentsRoot: string;
  agentsDir: string;
  settingsFile: string;
  projectsDir: string;
  github: Github;
  port: number;
  camHome?: string;
  fixedProfile?: string;
  // cam に渡す使用率の置き場。無ければ <camHome>/statusline。
  statuslineDir?: string;
  claude?: string;
  model?: string;
  effort?: Effort;
  botModel?: string;
  bashGuard?: string;
  tracker?: Tracker;
  maxTurns: number;
  // 無ければ、同時に動く bot の数に上限は無い。
  maxBots?: number;
  allowedOrigins: string[];
};

// 決めないとアカウントごとの既定になり、同じ依頼でも Sonnet と Opus が替わる。選んだ根拠は docs/design.md の「モデル」。
const DEFAULT_MODEL = "sonnet";

// 足してよい Origin は手元だけ。前の版の常駐が残した外の Origin は、環境変数にあっても通さない。
const LOCAL_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/;

const GITHUB_REMOTE = /github\.com[:/]([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i;

function repoOfCheckout(dir: string): string | undefined {
  if (!existsSync(join(dir, ".git")) || !Bun.which("git")) return undefined;
  const result = Bun.spawnSync(["git", "-C", dir, "remote", "get-url", "origin"], { stdout: "pipe", stderr: "ignore" });
  return result.exitCode === 0 ? GITHUB_REMOTE.exec(result.stdout.toString().trim())?.[1] : undefined;
}

function githubOf(settings: Settings, roots: string[]): Github {
  const { owner, commitEmail, trusted, ownRepos, privatePatterns } = settings.github;
  const derived = roots.map(repoOfCheckout).filter((repo) => repo !== undefined);
  return {
    owner,
    commitEmail,
    trusted: [...(owner ? [owner] : []), ...trusted].map((name) => name.toLowerCase()),
    ownRepos: [...new Set([...derived, ...ownRepos].map((repo) => repo.toLowerCase()))],
    privatePatterns,
  };
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const repoRoot = resolve(import.meta.dir, "../..");
  const home = overrides.home ?? cosHome();
  const settingsFile = overrides.settingsFile ?? settingsPath(home);
  const settings = readSettings(settingsFile);
  const agentsRoot = overrides.agentsRoot ?? process.env.COS_AGENTS_ROOT ?? repoRoot;
  const port = intEnv("COS_PORT", 4517);
  const bashGuard = process.env.COS_BASH_GUARD ?? settings.bashGuard;
  if (bashGuard && !existsSync(bashGuard)) throw new Error(`設定の bashGuard が無い: ${bashGuard}`);
  return {
    home,
    space: process.env.COS_SPACE ?? join(home, "space"),
    repoRoot,
    agentsRoot,
    agentsDir: join(agentsRoot, ".claude", "agents"),
    settingsFile,
    projectsDir: settings.projectsDir ?? join(home, "projects"),
    github: githubOf(settings, [...new Set([repoRoot, agentsRoot])]),
    port,
    camHome: process.env.CAM_HOME || settings.cam,
    fixedProfile: process.env.COS_PROFILE || undefined,
    statuslineDir: process.env.CAM_STATUSLINE_DIR || undefined,
    claude: process.env.COS_CLAUDE || undefined,
    model: process.env.COS_MODEL || DEFAULT_MODEL,
    effort: (process.env.COS_EFFORT as Effort | undefined) || undefined,
    botModel: process.env.COS_BOT_MODEL || undefined,
    bashGuard: bashGuard || undefined,
    tracker: settings.tracker,
    maxTurns: intEnv("COS_MAX_TURNS", 40),
    maxBots: intEnv("COS_MAX_BOTS", settings.maxBots),
    allowedOrigins: [
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      ...listEnv("COS_ALLOWED_ORIGINS").filter((origin) => LOCAL_ORIGIN.test(origin)),
    ],
    ...overrides,
  };
}
