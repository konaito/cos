// push の1回の判定で使う調べ。同じ repo は1回だけ調べる。
import type { Look } from "./repolookup.ts";
import type { World } from "./world.ts";

export class Unreadable extends Error {}

export function judging(world: World) {
  const looks = new Map<string, Promise<Look>>();
  const assumed = new Set<string>();
  const fallen = new Set<string>();
  const look = (repo: string) => {
    const key = repo.toLowerCase();
    const found = looks.get(key) ?? world.look(repo);
    looks.set(key, found);
    return found;
  };
  const unreadable = async (repo: string, explain: () => Promise<string>) => new Unreadable(`${repo} の公開範囲などを調べられないので、push を止めました。${await explain()}`);

  // push 先だけは、調べられなければ public とみなし、既定のブランチと fork かは前に調べた値を使う。
  const target: World = {
    ...world,
    repo: async (repo) => {
      const found = await look(repo);
      if ("facts" in found) {
        if (found.byRest) fallen.add(repo);
        return found.facts;
      }
      if (!found.last) throw await unreadable(repo, found.explain);
      fallen.add(repo);
      assumed.add(repo);
      return { ...found.last, visibility: "PUBLIC" };
    },
  };
  // 漏れ検査の参照先は、「public」とみなすと通る側になるので、本当に調べた値だけを使う。
  const references: World = {
    ...world,
    repo: async (repo) => {
      const found = await look(repo);
      if ("facts" in found) return found.facts;
      throw await unreadable(repo, found.explain);
    },
  };
  // fellBack は、GraphQL が失敗しても先へ進む repo。assumed はそのうち、public とみなした repo。
  return { target, references, assumed: (repo: string) => assumed.has(repo), fellBack: (repo: string) => fallen.has(repo) };
}
