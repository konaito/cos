import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import type { Policy } from "./access.ts";
import { parseSimpleCommands } from "./commands.ts";
import { singleGh } from "./ghargs.ts";
import { commandOf, deny } from "./hooks.ts";
import type { Tracker } from "./settings.ts";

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
type Extras = { tracker?: Tracker; scripts?: string[] };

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
    const command = commandOf(input.tool_input);
    // マージの条件は authority.ts の hook が見る。
    if (access === "manage" && singleGh(command, "pr", "merge")) return {};
    const reason = writeViolation(command, { tracker: reach === "none" ? undefined : tracker, scripts });
    if (!reason) return {};
    return deny(`${reason}。${bot} は読むだけの bot。読むコマンドは、変数・リダイレクト・コマンド置換を使わない短い形で打つ。書き込みは別の書き方で回避せず、できなかったこととして報告する`);
  };
}
