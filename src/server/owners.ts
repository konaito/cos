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

export async function writableRepo(repo: string, world: World): Promise<RepoFacts | string> {
  const wrong = ownedRepo(repo, world.github);
  if (wrong) return wrong;
  const facts = await world.repo(repo);
  if (!facts) return `${repo} が GitHub にありません`;
  if (facts.nameWithOwner.toLowerCase() !== repo.toLowerCase()) return `${repo} は ${facts.nameWithOwner} に移っています`;
  if (facts.isFork) return `${repo} は他人のリポジトリの fork です`;
  return facts;
}
