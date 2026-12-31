// repo の公開範囲などの調べ。GraphQL の失敗を REST で1回だけ調べ直すのは、push の判定だけ。
import { z } from "zod";
import { clockOf, countGh, headerOf, limitUntil } from "./ghlimit.ts";
import type { RepoFacts, run, Visibility } from "./world.ts";

type Exec = typeof run;

export const GH_TIMEOUT_MS = 25_000;

// 公開範囲は、後で使わないように持たない。
export type KnownRepo = Pick<RepoFacts, "nameWithOwner" | "isFork" | "defaultBranch" | "parent">;
export type Known = Map<string, KnownRepo>;

export type Look = { facts: RepoFacts | undefined; byRest?: true } | { explain: () => Promise<string>; last?: KnownRepo };

export function remember(known: Known, repo: string, facts: RepoFacts | undefined): void {
  const key = repo.toLowerCase();
  if (facts) known.set(key, { nameWithOwner: facts.nameWithOwner, isFork: facts.isFork, defaultBranch: facts.defaultBranch, parent: facts.parent });
  else known.delete(key);
}

export function viewRepo(exec: Exec, repo: string) {
  countGh("hook の GraphQL");
  return exec(["gh", "repo", "view", repo, "--json", "nameWithOwner,visibility,isFork,defaultBranchRef,parent"], GH_TIMEOUT_MS);
}

export function viewedFacts(out: string): RepoFacts {
  const facts = JSON.parse(out) as { nameWithOwner: string; visibility: Visibility; isFork: boolean; defaultBranchRef: { name: string } | null; parent?: { name: string; owner: { login: string } } | null };
  return { nameWithOwner: facts.nameWithOwner, visibility: facts.visibility, isFork: facts.isFork, defaultBranch: facts.defaultBranchRef?.name || "main", parent: facts.parent ? `${facts.parent.owner.login}/${facts.parent.name}` : undefined };
}

export const isUnresolved = (err: string) => /Could not resolve to a Repository/i.test(err);

const RestRepo = z.object({ full_name: z.string(), visibility: z.enum(["public", "private", "internal"]), fork: z.boolean(), default_branch: z.string().min(1), parent: z.object({ full_name: z.string() }).optional() });

type Failure = { failure: string; resetAt?: number };

async function byGraphql(exec: Exec, repo: string): Promise<{ facts: RepoFacts | undefined } | Failure> {
  try {
    const { out, err, code } = await viewRepo(exec, repo);
    if (code === 0) return { facts: viewedFacts(out) };
    return isUnresolved(err) ? { facts: undefined } : { failure: err };
  } catch (error) {
    return { failure: String(error) };
  }
}

function restResetAt(response: string): number | undefined {
  const retry = headerOf(response, "retry-after");
  if (retry) return Date.now() + Number(retry) * 1000;
  const reset = headerOf(response, "x-ratelimit-reset");
  return headerOf(response, "x-ratelimit-remaining") === "0" && reset ? Number(reset) * 1000 : undefined;
}

// REST の 404 は権限が無いときにも返るので、「無い」とは扱わず、失敗にする。
async function byRest(exec: Exec, repo: string): Promise<{ facts: RepoFacts } | Failure> {
  try {
    countGh("hook の REST");
    const { out, err, code } = await exec(["gh", "api", "-i", `repos/${repo}`], GH_TIMEOUT_MS);
    if (code !== 0) return { failure: err, resetAt: restResetAt(out) };
    const found = RestRepo.parse(JSON.parse(out.slice(/\r?\n\r?\n/.exec(out)?.index ?? 0)));
    return { facts: { nameWithOwner: found.full_name, visibility: found.visibility.toUpperCase() as Visibility, isFork: found.fork, defaultBranch: found.default_branch, parent: found.parent?.full_name } };
  } catch (error) {
    return { failure: String(error) };
  }
}

async function advice(exec: Exec, graphql: Failure, rest: Failure): Promise<string> {
  const limited = ({ failure }: Failure) => /rate limit/i.test(failure);
  if (!limited(graphql) && !limited(rest)) return `回数制限ではない失敗です（${graphql.failure.trim().slice(0, 120)}）。通信の不調なら数分後に、認証の失敗なら直してから、やり直してください`;
  const at = (limited(graphql) ? await limitUntil(exec) : undefined) ?? rest.resetAt;
  return at === undefined
    ? "GitHub の API の回数制限です。解ける時刻は読めないので、10分ほど空けてやり直してください"
    : `GitHub の API の回数制限です。${clockOf(at)}に解けるので、それより後にやり直してください`;
}

export async function lookRepo(exec: Exec, repo: string, known?: Known): Promise<Look> {
  const first = await byGraphql(exec, repo);
  const found = "facts" in first ? first : await byRest(exec, repo);
  if ("facts" in found) {
    if (known) remember(known, repo, found.facts);
    return "facts" in first ? first : { facts: found.facts, byRest: true };
  }
  return { explain: () => advice(exec, first as Failure, found), last: known?.get(repo.toLowerCase()) };
}
