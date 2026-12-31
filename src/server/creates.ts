import { join, resolve } from "node:path";
import { looseCommands, programOf } from "./commands.ts";
import { operands, readFlags, singleGh } from "./ghargs.ts";
import { secretIn } from "./leaks.ts";
import { NO_OWNER, ownedName } from "./owners.ts";
import { isInside } from "./paths.ts";
import type { World } from "./world.ts";

export function createsRepo(command: string): boolean {
  return looseCommands(command).some(([path = "", ...args]) => programOf(path) === "gh" && operands(args).slice(0, 2).join(" ") === "repo create");
}

export async function createViolation(command: string, cwd: string, place: string, world: World): Promise<string | undefined> {
  const { owner, commitEmail } = world.github;
  if (!owner || !commitEmail) return NO_OWNER;
  const form = `gh repo create ${owner}/<名前> --private --source ${place}/<呼び出しのID>/<名前> --push`;
  const args = singleGh(command, "repo", "create");
  if (!args) return `リポジトリの作成は単独のコマンドで実行してください（形を直す: ${form}）`;
  const flags = readFlags(
    args,
    { "--source": "source", "-s": "source", "--remote": "remote", "-r": "remote", "--description": "description", "-d": "description" },
    { "--private": "private", "--push": "push" },
  );
  const publishes = args.some((arg) => /^--(public|internal)/.test(arg));
  if (typeof flags === "string") return `リポジトリの作成の指定を読み取れませんでした。${flags}（${publishes ? "" : "形を直す: "}${form}）`;
  const [repo = "", ...extra] = flags.rest;
  const name = ownedName(repo, world.github);
  const source = flags.values.get("source");
  const unqualified = extra.length === 0 && repo !== "" && !repo.includes("/");
  if (!name || extra.length > 0) return `作れるのは ${owner}/<名前> のリポジトリ1つずつです（${unqualified ? "形を直す: " : ""}${form}）`;
  if (!flags.switches.has("private")) return "新しいリポジトリは private だけです。--private を付けてください（形を直す）";
  if (!source || !flags.switches.has("push")) return `リポジトリの作成の形が違います（形を直す: ${form}）`;

  const dir = resolve(cwd, source.replace(/^~(?=\/)/, world.home));
  if (!isInside(place, dir, cwd)) return `最初のコミットは ${place}/ の下で作ってください（形を直す）`;
  const taken = join(world.projectsDir, name);
  if (world.exists(taken)) return `${taken} が既にあります。別の名前にしてください`;
  if (await world.repo(repo)) return `${repo} が GitHub に既にあります。別の名前にしてください`;

  const seed = await world.seed(dir);
  if (!isInside(dir, seed.root, cwd)) return `${dir} は git のリポジトリのルートではありません（形を直す）`;
  if (seed.branch !== "main" || seed.commits !== 1) return `main に置けるのは最初のコミット1つだけです（いまは ${seed.branch} に ${seed.commits} つ）。残りは PR で足してください（形を直す: 作業の置き場の下の新しいディレクトリに、コミット1つで作り直す）`;
  if (seed.dirty) return "コミットしていない変更があります（形を直す: 最初のコミット1つにまとめる）";
  if (seed.remotes > 0) return "既に remote があります";
  const secret = secretIn(seed.files, seed.text);
  return secret ? `最初のコミットを確認したところ、${secret}` : undefined;
}
