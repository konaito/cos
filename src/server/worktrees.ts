import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { expandHome } from "./probe.ts";

// コマンドの文字列だけでは場所が分からない worktree（変数、相対パス）を、リポジトリの側から見つける。
// git は動かさず、.git/worktrees の下のファイルを読むだけにする。

export type Linked = { path: string; repo: string; branch?: string; madeAt: number };

// コマンドの時刻と、ファイルの時刻のずれの許し。
export const SLACK_MS = 1000;

const list = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

export function reposUnder(roots: readonly string[]): string[] {
  const candidates = roots.flatMap((root) => [...(root.endsWith(".wt") ? [root.slice(0, -3)] : []), root, ...list(root).map((name) => join(root, name))]);
  return [...new Set(candidates.filter((dir) => existsSync(join(dir, ".git", "HEAD"))))];
}

export function linkedWorktrees(repos: readonly string[]): Linked[] {
  return repos.flatMap((repo) =>
    list(join(repo, ".git", "worktrees")).flatMap((name): Linked[] => {
      const admin = join(repo, ".git", "worktrees", name);
      try {
        const link = readFileSync(join(admin, "gitdir"), "utf8").trim();
        const branch = /^ref: refs\/heads\/(.+)$/.exec(readFileSync(join(admin, "HEAD"), "utf8").trim())?.[1];
        return [{ path: canonical(dirname(resolve(admin, link))), repo: canonical(repo), branch, madeAt: statSync(join(admin, "gitdir")).birthtimeMs }];
      } catch {
        return [];
      }
    }),
  );
}

export const madeBetween = (linked: readonly Linked[], from: string, to: string): Linked[] =>
  linked.filter(({ madeAt }) => madeAt >= Date.parse(from) - SLACK_MS && madeAt <= Date.parse(to) + SLACK_MS);

// 同じ場所が、リンクの有無で2件にならないようにする。
function canonical(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(canonical(parent), basename(path));
}

// コマンドに書かれた場所を絶対パスにする。相対の <repo>.wt/<name> は、同じ名前のリポジトリが1つのときに決まる。
export function pathOf(written: string, repos: readonly string[]): string | undefined {
  const path = expandHome(written);
  if (isAbsolute(path) && !path.includes("$")) return canonical(path);
  const [, name, rest] = /([^/]+)\.wt\/(.+)$/.exec(path) ?? [];
  const found = repos.filter((repo) => basename(repo) === name);
  return found.length === 1 && !rest!.includes("$") ? canonical(`${found[0]!}.wt/${rest}`) : undefined;
}
