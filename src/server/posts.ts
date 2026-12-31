import { resolve } from "node:path";
import { programOf } from "./commands.ts";
import { readFlags, singleGh } from "./ghargs.ts";
import { publicLeak } from "./leaks.ts";
import { ownedRepo, writableRepo } from "./owners.ts";
import { commandsOf, GITHUB_URL, readingsOf, withoutNote } from "./pushes.ts";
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

type Post = { verb: string; args: string[]; wrapped: boolean };

const GROUPS = new Set(["pr", "issue"]);
const REPO_FLAG = /^(?:-R=?|--repo=)(.+)$/;

function postsIn(command: string): Post[] {
  return commandsOf(command).flatMap(({ words: [path = "", ...args], wrapped }) => {
    if (programOf(path) !== "gh") return [];
    let at = 0;
    while (args[at]?.startsWith("-")) at += args[at] === "-R" || args[at] === "--repo" ? 2 : 1;
    const [group = "", action = ""] = args.slice(at);
    const verb = `${group} ${action === "new" ? "create" : action}`;
    return GROUPS.has(group) && GH_POSTS.has(verb) ? [{ verb, args: [...args.slice(0, at), ...args.slice(at + 2)], wrapped }] : [];
  });
}

async function checkPost({ verb, args }: Post, command: string, cwd: string, world: World): Promise<string | undefined> {
  const flags = readFlags(args, POST_VALUES, POST_SWITCHES);
  if (typeof flags === "string") return `gh ${verb} の指定を読めませんでした。${flags}`;
  if (flags.rest.some((arg) => !/^\d+$/.test(arg))) return `gh ${verb} の対象は番号で書いてください`;
  if (flags.values.get("head")?.includes(":")) return "PR の head は同じリポジトリのブランチにしてください";
  const repo = flags.values.get("repo");
  const wrong = ownedRepo(repo, world.github);
  if (wrong) return wrong;
  const facts = await writableRepo(repo!, world);
  if (typeof facts === "string") return facts;
  if (facts.visibility === "PRIVATE") return undefined;

  const [group = "", action = ""] = verb.split(" ");
  const plain = singleGh(command, group, action);
  if (!plain) return `${repo} は public です。本文を確認してから通すので、gh ${verb} だけを、変数を使わない単独のコマンドで実行してください`;
  const plainFlags = readFlags(plain, POST_VALUES, POST_SWITCHES);
  if (typeof plainFlags === "string") return `gh ${verb} の指定を読めませんでした。${plainFlags}`;
  const texts = [...plainFlags.values.values()];
  const file = plainFlags.values.get("file");
  if (file !== undefined) {
    const full = resolve(cwd, file.replace(/^~(?=\/)/, world.home));
    if (file === "-" || !world.exists(full)) return `${repo} は public で、本文のファイル ${file} を読み込めません。先に書いておいてください`;
    texts.push(world.read(full));
  }
  const leak = await publicLeak([], texts.join("\n"), world);
  return leak ? `${repo} は public です。タイトルと本文を確認したところ、${leak}` : undefined;
}

export async function postViolation(command: string, cwd: string, world: World): Promise<string | undefined> {
  for (const post of postsIn(command)) {
    const reason = await checkPost(post, command, cwd, world);
    if (reason) return reason;
  }
  return undefined;
}

const SWITCHES = new Set([...Object.keys(POST_SWITCHES), "-w", "--web", "-e", "--editor", "--dry-run", "--no-maintainer-edit", "--fill-verbose", "--create-if-none", "--delete-last", "--yes"]);
const THREAD_URL = /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/\d+/i;

// gh が書き込む先の候補。決められない形があれば undefined。
function namedTargets(args: string[]): string[] | undefined {
  const repos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const joined = REPO_FLAG.exec(arg)?.[1];
    if (arg === "-R" || arg === "--repo") repos.push(args[++i] ?? "");
    else if (joined !== undefined) repos.push(joined);
    else if (/^-[dfwe]+R/.test(arg)) return undefined;
    else if (arg.startsWith("-")) {
      if (!arg.includes("=") && !SWITCHES.has(arg)) i++;
    } else if (arg.includes("$") || arg.includes("`")) return undefined;
    else {
      const url = THREAD_URL.exec(arg)?.[1];
      if (url) repos.push(url);
    }
  }
  return repos;
}

type Remotes = (dir: string) => Promise<string>;

// -R が無いときの gh は、居場所の remote から宛先を決める。
async function localTargets(command: string, cwd: string, home: string, remotes: Remotes): Promise<string[] | undefined> {
  if (/\bGH_(REPO|HOST)=/.test(command)) return undefined;
  const dirs = new Set([cwd]);
  for (const commands of readingsOf(command)) {
    let current = cwd;
    for (const { words: [name = "", path = home] } of commands) {
      if (name === "pushd" || name === "popd") return undefined;
      if (name !== "cd") continue;
      if (/[$`*?]/.test(path)) return undefined;
      current = resolve(current, path.replace(/^~(?=$|\/)/, home));
      dirs.add(current);
    }
  }
  const repos: string[] = [];
  for (const dir of dirs) {
    const urls = (await remotes(dir)).split("\n").filter(Boolean).map((line) => line.split(/\s+/)[1] ?? "");
    const found = urls.map((url) => GITHUB_URL.exec(url)?.[1]);
    if (found.length === 0 || found.some((repo) => repo === undefined)) return undefined;
    repos.push(...(found as string[]));
  }
  return repos;
}

// 実装の役でない bot には、宛先が private だと確かめられないときだけ、実装の役と同じ条件を掛ける。
export async function outsiderPostViolation(command: string, cwd: string, world: World, remotes: Remotes): Promise<string | undefined> {
  const text = withoutNote(command);
  for (const post of postsIn(text)) {
    const flagged = post.args.some((arg) => arg === "-R" || arg === "--repo" || REPO_FLAG.test(arg));
    const named = namedTargets(post.args);
    const local = flagged || post.wrapped ? [] : await localTargets(text, cwd, world.home, remotes);
    let closed = named !== undefined && local !== undefined && (flagged || !post.wrapped) && named.length + local.length > 0;
    for (const repo of closed ? [...named!, ...local!] : []) closed &&= (await world.repo(repo))?.visibility === "PRIVATE";
    if (closed) continue;
    const reason = await checkPost(post, command, cwd, world);
    if (reason) return reason;
  }
  return undefined;
}
