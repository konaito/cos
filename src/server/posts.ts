import { resolve } from "node:path";
import { looseCommands, programOf } from "./commands.ts";
import { readFlags, singleGh } from "./ghargs.ts";
import { publicLeak } from "./leaks.ts";
import { NO_OWNER, ownedName, ownedRepo, upstreamRepo, writableRepo } from "./owners.ts";
import type { RepoFacts, World } from "./world.ts";

const GH_POSTS = new Set(["pr create", "pr edit", "pr comment", "issue create", "issue edit", "issue comment"]);
const POST_VALUES = Object.fromEntries(
  Object.entries({
    repo: ["-R", "--repo"],
    title: ["-t", "--title"],
    body: ["-b", "--body"],
    file: ["-F", "--body-file"],
    head: ["-H", "--head"],
    base: ["-B", "--base"],
    assignee: ["-a", "--assignee", "--add-assignee"],
    label: ["-l", "--label", "--add-label"],
    removedLabel: ["--remove-label"],
    removedAssignee: ["--remove-assignee"],
    milestone: ["-m", "--milestone"],
  }).flatMap(([key, names]) => names.map((name) => [name, key])),
);
const POST_SWITCHES = { "-d": "draft", "--draft": "draft", "-f": "fill", "--fill": "fill", "--fill-first": "fill", "--edit-last": "last" };

const UPSTREAM_POSTS: Record<string, ReadonlySet<string>> = {
  "pr create": new Set(["repo", "title", "body", "file", "head", "base", "draft"]),
  "pr edit": new Set(["repo", "title", "body", "file", "base"]),
  "pr comment": new Set(["repo", "body", "file", "last"]),
  "issue comment": new Set(["repo", "body", "file", "last"]),
};

type Post = Exclude<ReturnType<typeof readFlags>, string>;

async function upstreamTarget(verb: string, repo: string, flags: Post, world: World): Promise<RepoFacts | string> {
  const { owner, commitEmail } = world.github;
  if (!owner || !commitEmail) return NO_OWNER;
  const allowed = UPSTREAM_POSTS[verb];
  if (!allowed) return `${repo} は ${owner} のリポジトリではありません。ほかの人のリポジトリでできるのは、PR の作成と更新、PR と issue へのコメントだけです`;
  const odd = [...flags.values.keys(), ...flags.switches].find((flag) => !allowed.has(flag));
  if (odd) return `${repo} への gh ${verb} では、${odd} は指定できません（形を直す: 題と本文だけを指定する）`;
  const facts = await upstreamRepo(repo, world);
  if (typeof facts === "string") return facts;
  if (verb === "pr create") {
    const [holder, branch, ...rest] = (flags.values.get("head") ?? "").split(":");
    if (!branch || rest.length > 0 || holder!.toLowerCase() !== owner.toLowerCase()) return `上流への PR の head は ${owner} の fork のブランチにしてください（形を直す: --head ${owner}:<ブランチ>）`;
    return facts;
  }
  const [number, ...rest] = flags.rest;
  if (!number || rest.length > 0) return `gh ${verb} の対象を番号で1つ書いてください（形を直す）`;
  if (verb === "pr edit") {
    const { author } = await world.view("pr", repo, number, ["author"]);
    if ((author as { login?: string } | undefined)?.login?.toLowerCase() !== owner.toLowerCase()) return `${repo}#${number} は ${owner} の PR ではありません。書き換えられません`;
  }
  return facts;
}

// 実行の直前の確認役は、解けた後の引数を渡してくる。
export async function upstreamPost(verb: string, repo: string, args: string[], world: World): Promise<RepoFacts | string> {
  const flags = readFlags(args, POST_VALUES, POST_SWITCHES);
  return typeof flags === "string" ? `gh ${verb} の指定を読めませんでした。${flags}（形を直す）` : upstreamTarget(verb, repo, flags, world);
}

export async function postViolation(command: string, cwd: string, world: World): Promise<string | undefined> {
  for (const [path = "", ...args] of looseCommands(command)) {
    if (programOf(path) !== "gh") continue;
    const verb = `${args[0]} ${args[1]}`;
    if (!GH_POSTS.has(verb)) continue;
    const flags = readFlags(args.slice(2), POST_VALUES, POST_SWITCHES);
    if (typeof flags === "string") return `gh ${verb} の指定を読めませんでした。${flags}（形を直す）`;
    if (flags.rest.some((arg) => !/^\d+$/.test(arg))) return `gh ${verb} の対象は番号で書いてください（形を直す）`;
    const repo = flags.values.get("repo");
    const upstream = repo !== undefined && ownedName(repo, world.github) === undefined;
    if (!upstream) {
      if (flags.values.get("head")?.includes(":")) return "PR の head は同じリポジトリのブランチにしてください（形を直す）";
      const wrong = ownedRepo(repo, world.github);
      if (wrong) return wrong;
    }
    const facts = upstream ? await upstreamTarget(verb, repo, flags, world) : await writableRepo(repo!, world);
    if (typeof facts === "string") return facts;
    if (facts.visibility === "PRIVATE") continue;

    const plain = singleGh(command, args[0]!, args[1]!);
    if (!plain) return `${repo} は public です。本文を確認してから通すので、gh ${verb} だけを、変数を使わない単独のコマンドで実行してください（形を直す）`;
    const plainFlags = readFlags(plain, POST_VALUES, POST_SWITCHES);
    if (typeof plainFlags === "string") return `gh ${verb} の指定を読めませんでした。${plainFlags}（形を直す）`;
    const texts = [...plainFlags.values.values()];
    const file = plainFlags.values.get("file");
    if (file !== undefined) {
      const full = resolve(cwd, file.replace(/^~(?=\/)/, world.home));
      if (file === "-" || !world.exists(full)) return `${repo} は public で、本文のファイル ${file} を読み込めません。先に書いておいてください（形を直す）`;
      texts.push(world.read(full));
    }
    const leak = await publicLeak([], texts.join("\n"), world);
    if (leak) return `${repo} は public です。タイトルと本文を確認したところ、${leak}`;
  }
  return undefined;
}
