import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { homedir } from "node:os";
import type { Policy } from "./access.ts";
import type { Tracker } from "./settings.ts";

const REDIRECTS = [/^2>&1(?=$|[\s;|&])/, /^[12]?>\s?\/dev\/null(?=$|[\s;|&])/];
const OPERATORS = ["&&", "||", ";", "|", "\n"];

export type Parsed = { segments: string[][] } | { unreadable: string };

// シェルの文のうち、引用符と && || ; | と /dev/null への出力だけを読む。読めない形は通さない側に倒す。
export function parseSimpleCommands(command: string): Parsed {
  const segments: string[][] = [];
  let words: string[] = [];
  let word: string | undefined;
  const endWord = () => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };

  for (let i = 0; i < command.length; ) {
    const char = command[i]!;
    const rest = command.slice(i);
    if (char === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return { unreadable: "閉じていない引用符" };
      word = (word ?? "") + command.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (char === '"') {
      word ??= "";
      i++;
      while (i < command.length && command[i] !== '"') {
        if (command[i] === "`" || command[i] === "$") {
          const home = /^\$(HOME\b|\{HOME\})/.exec(command.slice(i));
          if (!home) return { unreadable: "コマンド置換か変数の展開" };
          word += homedir();
          i += home[0].length;
          continue;
        }
        if (command[i] === "\\" && /["\\$`]/.test(command[i + 1] ?? "")) i++;
        word += command[i] ?? "";
        i++;
      }
      if (i >= command.length) return { unreadable: "閉じていない引用符" };
      i++;
      continue;
    }
    if (word === undefined) {
      const redirect = REDIRECTS.map((pattern) => pattern.exec(rest)).find((match) => match !== null);
      if (redirect) {
        i += redirect[0].length;
        continue;
      }
    }
    const operator = OPERATORS.find((candidate) => rest.startsWith(candidate));
    if (operator) {
      endSegment();
      i += operator.length;
      continue;
    }
    if (char === " " || char === "\t") {
      endWord();
      i++;
      continue;
    }
    if (char === "$") {
      const home = /^\$(HOME\b|\{HOME\})/.exec(rest);
      if (!home) return { unreadable: "コマンド置換か変数の展開" };
      word = (word ?? "") + homedir();
      i += home[0].length;
      continue;
    }
    if (char === "~" && word === undefined && /^~(?=$|[\s/;|&])/.test(rest)) {
      word = homedir();
      i++;
      continue;
    }
    if (char === "#" && word === undefined) return { unreadable: "コメント" };
    if ("`<>&(){}\\\r".includes(char)) return { unreadable: `「${char === "\r" ? "CR" : char}」を使う形` };
    word = (word ?? "") + char;
    i++;
  }
  endSegment();
  return { segments };
}

// 1つだけの gh のコマンドなら、動詞の後の引数を返す。読めない形と、ほかのコマンドが付いた形は undefined。
export function singleGh(command: string, group: string, verb: string): string[] | undefined {
  const parsed = parseSimpleCommands(command);
  if ("unreadable" in parsed || parsed.segments.length !== 1) return undefined;
  const [name, first, second, ...args] = parsed.segments[0]!;
  return name === "gh" && first === group && second === verb ? args : undefined;
}

type Check = (args: string[]) => string | undefined;

const anyArgs: Check = () => undefined;
const without =
  (pattern: RegExp): Check =>
  (args) => {
    const hit = args.find((arg) => pattern.test(arg));
    return hit === undefined ? undefined : `${hit} は読むだけの bot では使えない`;
  };

const GIT_READS: Record<string, Check> = {
  log: anyArgs,
  show: anyArgs,
  diff: anyArgs,
  status: anyArgs,
  shortlog: anyArgs,
  describe: anyArgs,
  "rev-parse": anyArgs,
  "rev-list": anyArgs,
  "ls-files": anyArgs,
  "ls-tree": anyArgs,
  "for-each-ref": anyArgs,
  "merge-base": anyArgs,
  blame: anyArgs,
  branch: (args) =>
    args.every((arg) => /^(-a|-r|-v|-vv|-l|--all|--remotes|--list|--show-current|--(contains|merged|no-merged|sort|format)=.+)$/.test(arg))
      ? undefined
      : "git branch は一覧だけ（値は --merged=main の形で渡す）",
  remote: (args) => (args.length === 0 || args[0] === "-v" || args[0] === "get-url" ? undefined : "git remote は一覧だけ"),
  worktree: (args) => (args[0] === "list" ? undefined : "git worktree は list だけ"),
};

function checkGit(args: string[]): string | undefined {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) {
    if (args[i] === "-C") i += 2;
    else if (args[i] === "--no-pager") i += 1;
    else return `git ${args[i]} は使えない`;
  }
  const sub = args[i] ?? "";
  const check = Object.hasOwn(GIT_READS, sub) ? GIT_READS[sub] : undefined;
  if (!check) return `git ${sub} は読むコマンドの一覧に無い`;
  const rest = args.slice(i + 1);
  return without(/^--(ou|ext|textconv)/)(rest) ?? check(rest);
}

const GH_READS: Record<string, ReadonlySet<string>> = {
  pr: new Set(["list", "view", "status", "checks", "diff"]),
  issue: new Set(["list", "view", "status"]),
  repo: new Set(["list", "view"]),
  run: new Set(["list", "view"]),
  release: new Set(["list", "view"]),
  workflow: new Set(["list", "view"]),
  label: new Set(["list"]),
  search: new Set(["prs", "issues", "repos", "commits", "code"]),
};

const RAW_ACCEPT = /^Accept: application\/vnd\.github\.raw(\+json)?$/;

function checkGhApi(args: string[]): string | undefined {
  let get = false;
  let fields = false;
  let endpoint: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--paginate" || arg === "--slurp" || arg === "-i" || arg === "--include") continue;
    if (arg === "--jq" || arg === "-q" || arg === "--template" || arg === "-t") i++;
    else if (/^--(jq|template)=/.test(arg)) continue;
    else if (arg === "--method" || arg === "-X") {
      if (args[++i] !== "GET") return "gh api は GET だけ";
      get = true;
    } else if (arg === "--method=GET") get = true;
    else if (arg === "-f" || arg === "--raw-field") {
      fields = true;
      i++;
    } else if (arg === "-H" || arg === "--header") {
      if (!RAW_ACCEPT.test(args[++i] ?? "")) return "gh api の -H は 'Accept: application/vnd.github.raw' だけ";
    } else if (arg.startsWith("-")) return `gh api の ${arg} は使えない`;
    else if (endpoint === undefined) endpoint = arg;
    else return "gh api の引数が読めない";
  }
  if (endpoint === undefined) return "gh api の行き先が無い";
  if (/graphql/i.test(endpoint)) return "gh api graphql は書き込みもできるので使えない";
  return fields && !get ? "gh api で -f を使うときは --method GET を付ける" : undefined;
}

export function checkGh(args: string[]): string | undefined {
  const [group = "", verb = ""] = args;
  if (group === "api") return checkGhApi(args.slice(1));
  if (!Object.hasOwn(GH_READS, group) || !GH_READS[group]!.has(verb)) return `gh ${group} ${verb} は読むコマンドの一覧に無い`;
  return without(/^(--web|-[a-zA-Z]*w[a-zA-Z]*)$/)(args.slice(2));
}

// 読むコマンドのほかに、設定で許したスクリプトと、担当の台帳の読むコマンド。
export type Extras = { tracker?: Tracker; scripts?: string[] };

const RUNNERS: ReadonlySet<string> = new Set(["bun", "node", "python3", "bash", "sh"]);

function runsAllowedScript([name = "", script = "", verb = ""]: string[], { tracker, scripts = [] }: Extras): boolean {
  if (scripts.includes(name) || (RUNNERS.has(name) && scripts.includes(script))) return true;
  return tracker !== undefined && name === "bun" && script === tracker.script && tracker.reads.includes(verb);
}

const COMMANDS: Record<string, Check> = {
  cd: anyArgs,
  pwd: anyArgs,
  ls: anyArgs,
  cat: anyArgs,
  head: anyArgs,
  tail: anyArgs,
  wc: anyArgs,
  cut: anyArgs,
  tr: anyArgs,
  nl: anyArgs,
  stat: anyArgs,
  basename: anyArgs,
  dirname: anyArgs,
  echo: anyArgs,
  true: anyArgs,
  grep: anyArgs,
  jq: anyArgs,
  date: (args) => (args.every((arg) => /^[+-]/.test(arg)) ? undefined : "date は表示だけ"),
  uniq: (args) => (args.every((arg) => arg.startsWith("-")) ? undefined : "uniq はパイプの中だけで使う"),
  sort: without(/^(-[a-zA-Z]*o|--o|--compress|--files0|-T|--temp)/),
  rg: without(/^--(pre|hostname-bin)/),
  find: without(/^-(exec|execdir|ok|okdir|delete|fls|fprint.*)$/),
  git: checkGit,
  gh: checkGh,
};

export function segmentViolation(segment: string[], extras: Extras = {}): string | undefined {
  if (runsAllowedScript(segment, extras)) return undefined;
  const [name = "", ...args] = segment;
  const check = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  return check ? check(args) : `${name} は読むコマンドの一覧に無い`;
}

export function writeViolation(command: string, extras: Extras = {}): string | undefined {
  const parsed = parseSimpleCommands(command);
  if ("unreadable" in parsed) return `${parsed.unreadable}があり、読むだけのコマンドだと確かめられない`;
  for (const segment of parsed.segments) {
    const reason = segmentViolation(segment, extras);
    if (reason) return reason;
  }
  return undefined;
}

export function denyReadOnlyWrites(policy: Policy, tracker?: Tracker): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash") return {};
    const bot = input.agent_type;
    const { access, scripts, tracker: reach } = policy.of(bot);
    if (access !== "read" && access !== "manage") return {};
    const command = String((input.tool_input as { command?: unknown }).command ?? "");
    // マージの条件は authority.ts の hook が見る。
    if (access === "manage" && singleGh(command, "pr", "merge")) return {};
    const reason = writeViolation(command, { tracker: reach === "none" ? undefined : tracker, scripts });
    if (!reason) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `CoS の決まりで止めた: ${reason}。${bot} は読むだけの bot。読むコマンドは、変数・リダイレクト・コマンド置換を使わない短い形で打つ。書き込みは別の書き方で回避せず、できなかったこととして報告する`,
      },
    };
  };
}
