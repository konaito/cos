import { resolve } from "node:path";
import { looseCommands, programOf } from "./commands.ts";
import { readFlags, singleGh } from "./ghargs.ts";
import { publicLeak } from "./leaks.ts";
import { ownedRepo, writableRepo } from "./owners.ts";
import type { World } from "./world.ts";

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

export async function postViolation(command: string, cwd: string, world: World): Promise<string | undefined> {
  for (const [path = "", ...args] of looseCommands(command)) {
    if (programOf(path) !== "gh") continue;
    const verb = `${args[0]} ${args[1]}`;
    if (!GH_POSTS.has(verb)) continue;
    const flags = readFlags(args.slice(2), POST_VALUES, POST_SWITCHES);
    if (typeof flags === "string") return `gh ${verb} の指定を読めませんでした。${flags}（形を直す）`;
    if (flags.rest.some((arg) => !/^\d+$/.test(arg))) return `gh ${verb} の対象は番号で書いてください（形を直す）`;
    if (flags.values.get("head")?.includes(":")) return "PR の head は同じリポジトリのブランチにしてください（形を直す）";
    const repo = flags.values.get("repo");
    const wrong = ownedRepo(repo, world.github);
    if (wrong) return wrong;
    const facts = await writableRepo(repo!, world);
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
