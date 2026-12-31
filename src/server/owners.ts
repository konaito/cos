import type { Github } from "./config.ts";
import type { RepoFacts, World } from "./world.ts";

// 持ち主の repo なら、その名前。
export function ownedName(repo: string, { owner }: Github): string | undefined {
  const [holder = "", name = "", ...rest] = repo.split("/");
  return owner !== undefined && rest.length === 0 && holder.toLowerCase() === owner.toLowerCase() && /^[A-Za-z0-9][\w.-]*$/.test(name) ? name : undefined;
}

export const NO_OWNER = "設定ファイルに github.owner と github.commitEmail がないため、GitHub への書き込み操作は許可しません";

export function isTrusted(author: unknown, { trusted }: Github): boolean {
  const login = (author as { login?: unknown } | null | undefined)?.login;
  return typeof login === "string" && trusted.includes(login.toLowerCase());
}

export function ownedRepo(repo: string | undefined, github: Github): string | undefined {
  if (!github.owner || !github.commitEmail) return NO_OWNER;
  if (repo === undefined) return `宛先を -R ${github.owner}/<repo> で書いてください（形を直す）`;
  return ownedName(repo, github) !== undefined ? undefined : `${repo} は ${github.owner} のリポジトリではありません`;
}

async function foundRepo(repo: string, world: World): Promise<RepoFacts | string> {
  const facts = await world.repo(repo);
  if (!facts) return `${repo} が GitHub にありません`;
  if (facts.nameWithOwner.toLowerCase() !== repo.toLowerCase()) return `${repo} は ${facts.nameWithOwner} に移っています`;
  return facts;
}

async function ownRepo(repo: string, world: World): Promise<RepoFacts | string> {
  return ownedRepo(repo, world.github) ?? foundRepo(repo, world);
}

export async function writableRepo(repo: string, world: World): Promise<RepoFacts | string> {
  const facts = await ownRepo(repo, world);
  if (typeof facts === "string") return facts;
  return facts.isFork ? `${repo} は他人のリポジトリの fork です` : facts;
}

export async function pushableRepo(repo: string, world: World, parents: World = world): Promise<RepoFacts | string> {
  const facts = await ownRepo(repo, world);
  if (typeof facts === "string" || !facts.isFork) return facts;
  const parent = facts.parent === undefined ? undefined : await parents.repo(facts.parent);
  return facts.visibility === "PUBLIC" && parent?.visibility === "PUBLIC" ? facts : `${repo} は、public なリポジトリを fork した public なリポジトリだと確かめられない fork です`;
}

export async function upstreamRepo(repo: string, world: World): Promise<RepoFacts | string> {
  const { owner, commitEmail } = world.github;
  if (!owner || !commitEmail) return NO_OWNER;
  if (!/^[\w-]+\/[\w.-]+$/.test(repo)) return `宛先を -R <持ち主>/<repo> の形で書いてください（形を直す）`;
  if (repo.split("/")[0]!.toLowerCase() === owner.toLowerCase()) return `${repo} は ${owner} のリポジトリですが、名前が英数字で始まらないので書き込めません`;
  const facts = await foundRepo(repo, world);
  if (typeof facts === "string") return facts;
  return facts.visibility === "PUBLIC" ? facts : `${repo} は public ではない、${owner} のほかの人のリポジトリです`;
}
