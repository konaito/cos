import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import type { Config, Github } from "./config.ts";

// GitHub と手元の git から読む事実。柵の判断は World だけを見るので、試験では中身を差し替えられる。
export type Visibility = "PUBLIC" | "PRIVATE" | "INTERNAL" | "MISSING";
export type RepoFacts = { nameWithOwner: string; visibility: Visibility; isFork: boolean; defaultBranch: string };
export type Check = { name: string; state: "passed" | "failed" | "pending" };
export type PrFacts = {
  state: string;
  isDraft: boolean;
  author: string;
  crossRepository: boolean;
  base: string;
  head: string;
  checks: Check[];
  changedFiles: number;
  closes: { repo: string; number: number }[];
};
export type ChangedFile = { path: string; previousPath?: string };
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
  pr: (repo: string, number: number) => Promise<PrFacts>;
  files: (repo: string, number: number) => Promise<ChangedFile[]>;
  pushUrls: (dir: string, remote: string) => Promise<string[]>;
  outgoing: (dir: string, remote: string, branch: string) => Promise<Outgoing>;
  seed: (dir: string) => Promise<Seed>;
  exists: (path: string) => boolean;
  read: (path: string) => string;
};

const TIMEOUT_MS = 25_000;

export async function run(cmd: string[], timeout?: number): Promise<{ out: string; err: string; code: number }> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", timeout });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

async function output(cmd: string[]): Promise<string> {
  const { out, err, code } = await run(cmd, TIMEOUT_MS);
  if (code !== 0) throw new Error(`${cmd.slice(0, 5).join(" ")} が失敗した: ${err.trim().slice(0, 160)}`);
  return out;
}

const lines = (text: string) => text.split("\n").filter((line) => line !== "");

type RollupItem = { name?: string; context?: string; status?: string; conclusion?: string; state?: string };

export function checkOf(item: RollupItem): Check {
  const name = item.name ?? item.context ?? "?";
  if (item.state !== undefined) return { name, state: item.state === "SUCCESS" ? "passed" : /^(PENDING|EXPECTED)$/.test(item.state) ? "pending" : "failed" };
  if (item.status !== "COMPLETED") return { name, state: "pending" };
  return { name, state: /^(SUCCESS|NEUTRAL|SKIPPED)$/.test(item.conclusion ?? "") ? "passed" : "failed" };
}

const threadJson = async (kind: Thread, repo: string, selector: string, fields: string[]) =>
  JSON.parse(await output(["gh", kind, "view", selector, "-R", repo, "--json", [...new Set(fields)].join(",")])) as Record<string, unknown>;

export const realWorld = ({ github, projectsDir }: Pick<Config, "github" | "projectsDir">): World => ({
  github,
  projectsDir,
  home: homedir(),
  view: threadJson,
  authors: async (kind, repo) => {
    const items = JSON.parse(await output(["gh", kind, "list", "-R", repo, "--state", "all", "--limit", "1000", "--json", "author"])) as { author: { login?: string } | null }[];
    return [...new Set(items.map((item) => item.author?.login ?? ""))];
  },
  exists: existsSync,
  read: (path) => readFileSync(path, "utf8"),
  repo: async (repo) => {
    const { out, err, code } = await run(["gh", "repo", "view", repo, "--json", "nameWithOwner,visibility,isFork,defaultBranchRef"], TIMEOUT_MS);
    if (code !== 0) {
      if (/Could not resolve to a Repository/i.test(err)) return undefined;
      throw new Error(`gh repo view ${repo} が失敗した: ${err.trim().slice(0, 160)}`);
    }
    const facts = JSON.parse(out) as { nameWithOwner: string; visibility: Visibility; isFork: boolean; defaultBranchRef: { name: string } | null };
    return { nameWithOwner: facts.nameWithOwner, visibility: facts.visibility, isFork: facts.isFork, defaultBranch: facts.defaultBranchRef?.name || "main" };
  },
  pr: async (repo, number) => {
    const fields = "state,isDraft,author,isCrossRepository,baseRefName,headRefOid,statusCheckRollup,changedFiles,closingIssuesReferences";
    const pr = JSON.parse(await output(["gh", "pr", "view", String(number), "-R", repo, "--json", fields])) as {
      state: string;
      isDraft: boolean;
      author: { login: string };
      isCrossRepository: boolean;
      baseRefName: string;
      headRefOid: string;
      statusCheckRollup: RollupItem[] | null;
      changedFiles: number;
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
      changedFiles: pr.changedFiles,
      closes: (pr.closingIssuesReferences ?? []).map(({ number: issue, repository }) => ({ repo: `${repository.owner.login}/${repository.name}`, number: issue })),
    };
  },
  files: async (repo, number) => {
    const pages = JSON.parse(await output(["gh", "api", "--paginate", "--slurp", `repos/${repo}/pulls/${number}/files?per_page=100`])) as { filename: string; previous_filename?: string }[][];
    return pages.flat().map((file) => ({ path: file.filename, previousPath: file.previous_filename }));
  },
  pushUrls: async (dir, remote) => {
    const { out, code } = await run(["git", "-C", dir, "remote", "get-url", "--push", "--all", remote], TIMEOUT_MS);
    return code === 0 ? lines(out) : [];
  },
  outgoing: async (dir, remote, branch) => {
    const log = (...args: string[]) => output(["git", "-C", dir, "log", "--no-ext-diff", "--no-textconv", ...args, branch, "--not", `--remotes=${remote}`, "--"]);
    const [emails, files, messages, patch] = await Promise.all([
      log("--format=%ae%n%ce"),
      log("--format=", "--name-only", "--diff-filter=d", "--cc"),
      log("--format=%an%n%B"),
      log("--format=", "-p", "--cc", "--text"),
    ]);
    const added = lines(patch).filter((line) => /^ *\+/.test(line)).join("\n");
    return { emails: [...new Set(lines(emails))], files: lines(files), text: `${branch}\n${messages}\n${added}` };
  },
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
