import { isAbsolute, resolve } from "node:path";
import { looseCommands, parseSimpleCommands, programOf } from "./commands.ts";
import { publicLeak } from "./leaks.ts";
import { NO_OWNER, writableRepo } from "./owners.ts";
import { segmentViolation } from "./readonly.ts";
import type { World } from "./world.ts";

export const GITHUB_URL = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;

type Push = { dir: string; remote: string; branches: string[] };

const KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "builtin", "nocorrect", "noglob", "coproc", "time", "-"]);
const TOOLS = new Set(["git", "gh", "curl"]);
// 引数に書いた文を、git が別のコマンドとして動かすか、push と同じことをする形。
const PUSHES_WITHIN = new Set(["submodule", "rebase", "bisect", "filter-branch", "subtree", "lfs"]);

// wrapped は、知らないコマンドの引数に書いた git、gh、curl。どこで動くかは決められない。
type Command = { words: string[]; wrapped: boolean };

// looseCommands は { と } で文を分ける。引用符の外の ${名前} や {owner} は語の一部なので、値の分からない変数に置き換える。
const BRACED = /^(\$\{[^{}]*\}|\{[^\s{}]*\})/;

function keepBraces(command: string): string {
  let kept = "";
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if (char === "\\" && quote !== "'") kept += char + (command[++i] ?? "");
    else if (quote) {
      if (char === quote) quote = "";
      kept += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      kept += char;
    } else {
      const braced = BRACED.exec(command.slice(i))?.[0];
      kept += braced === undefined ? char : "$_";
      if (braced !== undefined) i += braced.length - 1;
    }
  }
  return kept;
}

// looseCommands は先頭の語を名前と読むので、予約語や知らないコマンドの後ろも拾い直す。
function reread(all: string[]): Command[] {
  const start = all.findIndex((word) => !KEYWORDS.has(word));
  const words = start < 0 ? [] : all.slice(start);
  if (words.length === 0) return [];
  if (TOOLS.has(programOf(words[0]!)) || segmentViolation(words) === undefined) return [{ words, wrapped: false }];
  const at = words.findIndex((word, i) => i > 0 && TOOLS.has(programOf(word)));
  return [{ words, wrapped: false }, ...(at < 0 ? [] : [{ words: words.slice(at), wrapped: true }])];
}

const distinct = <T>(items: T[]) => [...new Map(items.map((item) => [JSON.stringify(item), item])).values()];

// keepBraces は ${ から } までを中身ごと置き換えるので、そのままの読みも残す。
// cd を順に追う側は、読みを混ぜずに1つずつ使う。
export function readingsOf(command: string): Command[][] {
  return distinct([keepBraces(command), command].map((text) => looseCommands(text).flatMap(reread)));
}

export const commandsOf = (command: string): Command[] => distinct(readingsOf(command).flat());

// シェルが区切りと読まない空白や、行をつなぐ \ があると本文の始まりが変わるので、読める形を並べる。
const FILE = String.raw`>{1,2}[ \t]*[\w./~-]+`;
const NOTE = new RegExp(String.raw`^[ \t]*cat[ \t]+(?:${FILE}[ \t]+)?<<(-?)[ \t]*(['"])(\w+)\2(?:[ \t]+${FILE})?[ \t]*$`);

// ファイルに書くだけの here-document の本文を外す。引用符の中の << を開始と読まないように、1行目の cat だけを見る。
export function withoutNote(command: string): string {
  const [first = "", ...lines] = command.split("\n");
  const [, dash, , end] = NOTE.exec(first) ?? [];
  const close = end === undefined ? -1 : lines.findIndex((line) => (dash ? line.replace(/^\t+/, "") : line) === end);
  return close < 0 ? command : [first, ...lines.slice(close + 1)].join("\n");
}

export function pushesOf(command: string, cwd: string, home: string, readings = readingsOf(command)): Push[] | string {
  const found: Push[] = [];
  for (const commands of readings) {
    const read = pushesIn(commands, command, cwd, home);
    if (typeof read === "string") return read;
    found.push(...read);
  }
  return distinct(found);
}

function pushesIn(commands: Command[], command: string, cwd: string, home: string): Push[] | string {
  const pushes: Push[] = [];
  let dir: string | undefined = cwd;
  let rewires = /\bGIT_\w+=/.test(command);
  const move = (path: string) => {
    const full = path.replace(/^~(?=$|\/)/, home);
    if (/[$`*?]/.test(path) || (dir === undefined && !isAbsolute(full))) dir = undefined;
    else dir = resolve(dir ?? "/", full);
  };
  for (const { words: [path = "", ...args], wrapped } of commands) {
    const name = programOf(path);
    if (name === "pushd" || name === "popd") rewires = true;
    if (name === "cd") move(args[0] ?? home);
    if (name !== "git") continue;
    const before: string | undefined = dir;
    let i = 0;
    let configured = false;
    for (; i < args.length && args[i]!.startsWith("-"); i++) {
      if (args[i] === "-C") move(args[++i] ?? "");
      else if (args[i] !== "--no-pager") {
        configured = true;
        if (args[i] === "-c") i++;
      }
    }
    const sub = args[i] ?? "";
    if (sub === "remote" || sub === "config") rewires = true;
    if (args.slice(0, i).some((arg) => arg.startsWith("alias.")) || sub.includes("$") || sub === "send-pack") return "git のサブコマンドを読み取れません。git push の形で書いてください";
    if (PUSHES_WITHIN.has(sub) && args.slice(i + 1).some((arg) => /\bpush\b/.test(arg))) return `git ${sub} の中の push は宛先を読み取れません。git push の形で書いてください`;
    if (sub === "push") {
      if (wrapped) return "git push の前に、ほかのコマンドを置かないでください";
      if (dir === undefined) return "push するディレクトリを読み取れません。パスをそのまま書いてください";
      if (configured) return "git push の前には、-C 以外の指定を付けないでください";
      if (args.slice(i + 1).some((arg) => arg.startsWith("--rep"))) return "push 先は --repo ではなく、remote の名前で書いてください";
      const [remote = "", ...branches] = args.slice(i + 1).filter((arg) => !arg.startsWith("-"));
      pushes.push({ dir, remote, branches });
    }
    dir = before;
  }
  if (pushes.length > 0 && rewires) return "push と同じコマンドで、git の設定や環境変数を変えないでください";
  return pushes;
}

async function exposedBy({ dir, remote, branches }: Push, repo: string, world: World): Promise<string | undefined> {
  for (const branch of branches) {
    const outgoing = await world.outgoing(dir, remote, branch);
    const exposed = outgoing.emails.find((email) => !/(^|@)(users\.)?noreply\.github\.com$|^noreply@github\.com$/i.test(email));
    if (exposed) return `${repo} は public で、コミットの名義に ${exposed} が出ます。git -c user.email=${world.github.commitEmail} commit --amend --reset-author --no-edit で直してください`;
    const leak = await publicLeak(outgoing.files, outgoing.text, world);
    if (leak) return `${repo} は public です。push するコミットを確認したところ、${leak}`;
  }
  return undefined;
}

function isAlone(command: string): boolean {
  const parsed = parseSimpleCommands(command);
  return "segments" in parsed && parsed.segments.filter(([name]) => name !== "cd").length === 1;
}

async function targetViolation(url: string, push: Push, command: string, world: World): Promise<string | undefined> {
  const repo = GITHUB_URL.exec(url)?.[1];
  if (!repo) return `push 先の ${url} は ${world.github.owner} の GitHub のリポジトリではありません`;
  const facts = await writableRepo(repo, world);
  if (typeof facts === "string") return `push 先の ${facts}`;
  if (push.branches.some((branch) => branch.replace(/^refs\/heads\//, "") === facts.defaultBranch)) return `${facts.defaultBranch} は ${repo} の既定のブランチです。直接は push できません`;
  if (facts.visibility === "PRIVATE") return undefined;
  if (!isAlone(command)) return `${repo} は public です。push する内容を確認してから通すので、push だけを単独のコマンドで実行してください`;
  return exposedBy(push, repo, world);
}

export async function pushViolation(command: string, cwd: string, world: World): Promise<string | undefined> {
  // 予約語の後ろの cd は実行されないことがあるので、予約語を外さない読みでも宛先を決める。
  const unstripped = looseCommands(command).map((words) => ({ words, wrapped: false }));
  const pushes = pushesOf(command, cwd, world.home, [...readingsOf(command), unstripped]);
  if (typeof pushes === "string") return pushes;
  if (pushes.length > 0 && (!world.github.owner || !world.github.commitEmail)) return NO_OWNER;
  for (const push of pushes) {
    if (!/^[\w-]+$/.test(push.remote)) return "push 先は origin のような remote の名前で書いてください";
    const urls = await world.pushUrls(push.dir, push.remote);
    if (urls.length === 0) return `${push.dir} の ${push.remote} の宛先を読み込めません。worktree を用意してから push してください`;
    for (const url of urls) {
      const reason = await targetViolation(url, push, command, world);
      if (reason) return reason;
    }
  }
  return undefined;
}
