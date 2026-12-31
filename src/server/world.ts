import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import type { Config, Github } from "./config.ts";
import { countGh, limitNote } from "./ghlimit.ts";
import { GH_TIMEOUT_MS as TIMEOUT_MS, isUnresolved, lookRepo, remember, viewedFacts, viewRepo, type Known, type Look } from "./repolookup.ts";

export type Visibility = "PUBLIC" | "PRIVATE" | "INTERNAL" | "MISSING";
export type RepoFacts = { nameWithOwner: string; visibility: Visibility; isFork: boolean; defaultBranch: string; parent?: string };
type Check = { name: string; state: "passed" | "failed" | "pending" };
export type PrFacts = {
  state: string;
  isDraft: boolean;
  author: string;
  crossRepository: boolean;
  base: string;
  head: string;
  checks: Check[];
  closes: { repo: string; number: number }[];
};
export type Outgoing = { emails: string[]; files: string[]; text: string };
export type Seed = { root: string; branch: string; commits: number; dirty: boolean; remotes: number; files: string[]; text: string };

export type Thread = "issue" | "pr";

export type World = {
  home: string;
  github: Github;
  projectsDir: string;
  view: (kind: Thread, repo: string, selector: string, fields: string[]) => Promise<Record<string, unknown>>;
  authors: (kind: Thread, repo: string) => Promise<string[]>;
  repo: (repo: string) => Promise<RepoFacts | undefined>;
  // push の判定だけが使う。REST の調べ直しと、前に調べた値が付く。
  look: (repo: string) => Promise<Look>;
  pr: (repo: string, number: number) => Promise<PrFacts>;
  pushUrls: (dir: string, remote: string) => Promise<string[]>;
  remotes?: (dir: string) => Promise<{ name: string; url: string }[]>;
  outgoing: (dir: string, remote: string, branch: string, known?: string[]) => Promise<Outgoing>;
  // 手元の設定と ref を読むだけの git に使う。
  git: (dir: string, args: string[]) => Promise<{ out: string; code: number }>;
  seed: (dir: string) => Promise<Seed>;
  exists: (path: string) => boolean;
  read: (path: string) => string;
};

export async function run(cmd: string[], timeout?: number): Promise<{ out: string; err: string; code: number }> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", timeout });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

type Exec = typeof run;

const failed = async (exec: Exec, command: string, err: string) => new Error(`${command} が失敗した${await limitNote(exec, err)}: ${err.trim().slice(0, 160)}`);

const outputWith = (exec: Exec) => async (cmd: string[]) => {
  if (cmd[0] === "gh") countGh("hook の GraphQL");
  const { out, err, code } = await exec(cmd, TIMEOUT_MS);
  if (code !== 0) throw await failed(exec, cmd.slice(0, 5).join(" "), err);
  return out;
};

const lines = (text: string) => text.split("\n").filter((line) => line !== "");

type RollupItem = { name?: string; context?: string; status?: string; conclusion?: string; state?: string };

export function checkOf(item: RollupItem): Check {
  const name = item.name ?? item.context ?? "?";
  if (item.state !== undefined) return { name, state: item.state === "SUCCESS" ? "passed" : /^(PENDING|EXPECTED)$/.test(item.state) ? "pending" : "failed" };
  if (item.status !== "COMPLETED") return { name, state: "pending" };
  return { name, state: /^(SUCCESS|NEUTRAL|SKIPPED)$/.test(item.conclusion ?? "") ? "passed" : "failed" };
}

type Settled = Pick<Config, "github" | "projectsDir">;

// サーバーのメモリに置く。bot は書き換えられず、再起動で消える。
const lastSeen: Known = new Map();

export const realWorld = (config: Settled, exec: Exec = run, known: Known = lastSeen): World => worldWith(config, exec, outputWith(exec), known);

const worldWith = ({ github, projectsDir }: Settled, exec: Exec, output: (cmd: string[]) => Promise<string>, known: Known): World => ({
  github,
  projectsDir,
  home: homedir(),
  view: async (kind, repo, selector, fields) =>
    JSON.parse(await output(["gh", kind, "view", selector, "-R", repo, "--json", [...new Set(fields)].join(",")])) as Record<string, unknown>,
  authors: async (kind, repo) => {
    const items = JSON.parse(await output(["gh", kind, "list", "-R", repo, "--state", "all", "--limit", "1000", "--json", "author"])) as { author: { login?: string } | null }[];
    return [...new Set(items.map((item) => item.author?.login ?? ""))];
  },
  exists: existsSync,
  read: (path) => readFileSync(path, "utf8"),
  repo: async (repo) => {
    const { out, err, code } = await viewRepo(exec, repo);
    if (code !== 0 && !isUnresolved(err)) throw await failed(exec, `gh repo view ${repo}`, err);
    const facts = code === 0 ? viewedFacts(out) : undefined;
    remember(known, repo, facts);
    return facts;
  },
  look: (repo) => lookRepo(exec, repo, known),
  pr: async (repo, number) => {
    const fields = "state,isDraft,author,isCrossRepository,baseRefName,headRefOid,statusCheckRollup,closingIssuesReferences";
    const pr = JSON.parse(await output(["gh", "pr", "view", String(number), "-R", repo, "--json", fields])) as {
      state: string;
      isDraft: boolean;
      author: { login: string };
      isCrossRepository: boolean;
      baseRefName: string;
      headRefOid: string;
      statusCheckRollup: RollupItem[] | null;
      closingIssuesReferences: { number: number; repository: { name: string; owner: { login: string } } }[] | null;
    };
    return {
      state: pr.state,
      isDraft: pr.isDraft,
      author: pr.author.login,
      crossRepository: pr.isCrossRepository,
      base: pr.baseRefName,
      head: pr.headRefOid,
      checks: (pr.statusCheckRollup ?? []).map(checkOf),
      closes: (pr.closingIssuesReferences ?? []).map(({ number: issue, repository }) => ({ repo: `${repository.owner.login}/${repository.name}`, number: issue })),
    };
  },
  pushUrls: async (dir, remote) => {
    const { out, code } = await exec(["git", "-C", dir, "remote", "get-url", "--push", "--all", remote], TIMEOUT_MS);
    return code === 0 ? lines(out) : [];
  },
  remotes: async (dir) => {
    const { out, code } = await exec(["git", "-C", dir, "remote", "-v"], TIMEOUT_MS);
    if (code !== 0) return [];
    return lines(out).flatMap((line) => {
      const found = /^(\S+)\t(\S+) \(fetch\)/.exec(line);
      return found ? [{ name: found[1]!, url: found[2]! }] : [];
    });
  },
  outgoing: async (dir, remote, branch, known = []) => {
    const published = [remote, ...known].map((name) => `--remotes=${name}`);
    const log = (...args: string[]) => output(["git", "-C", dir, "log", "--no-ext-diff", "--no-textconv", ...args, branch, "--not", ...published, "--"]);
    const [emails, files, messages, patch] = await Promise.all([
      log("--format=%ae%n%ce"),
      log("--format=", "--name-only", "--diff-filter=d", "--cc"),
      log("--format=%an%n%B"),
      log("--format=", "-p", "--cc", "--text"),
    ]);
    const added = lines(patch).filter((line) => /^ *\+/.test(line)).join("\n");
    return { emails: [...new Set(lines(emails))], files: lines(files), text: `${branch}\n${messages}\n${added}` };
  },
  git: (dir, args) => exec(["git", "-C", dir, ...args], TIMEOUT_MS),
  seed: async (dir) => {
    const git = (...args: string[]) => output(["git", "-C", dir, ...args]);
    const [root, branch, commits, status, remotes, files, text] = await Promise.all([
      git("rev-parse", "--show-toplevel"),
      git("rev-parse", "--abbrev-ref", "HEAD"),
      git("rev-list", "--count", "HEAD"),
      git("status", "--porcelain"),
      git("remote"),
      git("ls-tree", "-r", "--name-only", "HEAD"),
      git("show", "--text", "--no-ext-diff", "--no-textconv", "HEAD"),
    ]);
    return {
      root: realpathSync(root.trim()),
      branch: branch.trim(),
      commits: Number(commits),
      dirty: status !== "",
      remotes: lines(remotes).length,
      files: lines(files),
      text,
    };
  },
});
