import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import type { Policy } from "./access.ts";
import { agyAllows, agyUsage } from "./agy.ts";
import { parseWithVariables, type Clause, type Word } from "./commands.ts";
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
  "show-ref": anyArgs,
  "check-ignore": anyArgs,
  // --filters と --textconv は、設定にあるプログラムを起動する。git は --te のような省略形も受けるので、使える形を並べる。
  "cat-file": (args) => {
    const hit = args.find((arg) => arg.startsWith("-") && !/^(-[tsep]|--batch|--batch-check|--batch=.*|--batch-check=.*|--batch-all-objects|--buffer|--unordered|--follow-symlinks)$/.test(arg));
    return hit === undefined ? undefined : `git cat-file の ${hit} は使えない`;
  },
  // -O は、見つかったファイルを指定のプログラムで開く。
  grep: without(/^(-[a-zA-Z0-9]*O|--op)/),
  tag: (args) => {
    const listing = args.includes("-l") || args.includes("--list");
    const flag = /^(-l|-i|-n\d*|--list|--ignore-case|--(contains|merged|no-merged)|--(contains|no-contains|merged|no-merged|sort|format|points-at)=.+)$/;
    return args.every((arg) => flag.test(arg) || (listing && !arg.startsWith("-"))) ? undefined : "git tag は一覧だけ（絞る語は -l を付けて渡す）";
  },
  // --list やほかの項目は、URL やヘッダーに入れた認証情報を出すことがある。
  config: (args) => {
    const [key = "", ...extra] = args.filter((arg) => !/^--(global|local|system|worktree|show-origin|show-scope|get|get-all)$/.test(arg));
    const readable = /^(user\.(name|email)|remote\.[^=]+\.url|branch\.[^=]+\.(remote|merge)|init\.defaultbranch|core\.(hookspath|bare|ignorecase|autocrlf))$/i;
    return extra.length === 0 && readable.test(key) ? undefined : "git config は user.name、remote.<名前>.url などを1つ読むだけ";
  },
  stash: (args) => (args[0] === "list" ? undefined : "git stash は list だけ"),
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
  return without(/^--(ou|ext|textc)/)(rest) ?? check(rest);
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

// --show-token を付けなければ、トークンは伏せて出る。
function checkGhAuthStatus(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--hostname") i++;
    else if (!/^(-a|--active|--hostname=.+)$/.test(arg)) return `gh auth status の ${arg} は使えない`;
  }
  return undefined;
}

export function checkGh(args: string[]): string | undefined {
  const [group = "", verb = ""] = args;
  if (group === "api") return checkGhApi(args.slice(1));
  if (group === "auth" && verb === "status") return checkGhAuthStatus(args.slice(2));
  if (!Object.hasOwn(GH_READS, group) || !GH_READS[group]!.has(verb)) return `gh ${group} ${verb} は読むコマンドの一覧に無い`;
  return without(/^(--web|-[a-zA-Z]*w[a-zA-Z]*)(=.*)?$/)(args.slice(2));
}

// 読むコマンドのほかに、設定で許したスクリプトと、担当の台帳の読むコマンド。
type Extras = { tracker?: Tracker; scripts?: string[] };

const RUNNERS: ReadonlySet<string> = new Set(["bun", "node", "python3", "bash", "sh"]);

function runsAllowedScript([name = "", script = "", verb = ""]: string[], { tracker, scripts = [] }: Extras): boolean {
  if (scripts.includes(name) || (RUNNERS.has(name) && scripts.includes(script))) return true;
  return tracker !== undefined && name === "bun" && script === tracker.script && tracker.reads.includes(verb);
}

// 行の番号を指して出すだけの形。sed の台本は、ほかの形だと書き込みもコマンドの実行もできる。
const SED_PRINT = /^(\d+|\$)(,(\d+|\$))?p(;(\d+|\$)(,(\d+|\$))?p)*$/;

// zsh の test は、-v、-R、-t の引数にある $(…) を実行する。グロブは、ファイル名がその指定になれる。
function checkTest(args: string[]): string | undefined {
  const words = args.at(-1) === "]" ? args.slice(0, -1) : args;
  const hit = words.find((arg) => /^-[vRt]$|[*?[]/.test(arg));
  return hit === undefined ? undefined : `test の ${hit} は使えない`;
}

const namesOnly: Check = (args) => (args.every((arg) => arg === "-a" || !arg.startsWith("-")) ? undefined : "名前を調べるだけ");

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
  false: anyArgs,
  which: namesOnly,
  type: namesOnly,
  command: ([flag = "", ...args]) => (/^-[vV]$/.test(flag) ? namesOnly(args) : "command は -v と -V だけ"),
  du: anyArgs,
  df: anyArgs,
  realpath: anyArgs,
  readlink: anyArgs,
  cmp: anyArgs,
  comm: anyArgs,
  shasum: anyArgs,
  // -l は pr を起動する。
  diff: without(/^(-[a-zA-Z0-9]*l|--pa)/),
  // -C はファイルを作り、-z と -Z は展開のプログラムを起動する。
  file: without(/^(-[a-zA-Z0-9]*[CzZS]|--(c|unc|no-s))/),
  test: checkTest,
  "[": checkTest,
  sed: ([flag, script = "", ...files]) =>
    flag === "-n" && SED_PRINT.test(script) && files.every((file) => !file.startsWith("-")) ? undefined : "sed は -n '1,20p' の形だけ",
  grep: anyArgs,
  jq: anyArgs,
  date: (args) => (args.every((arg) => /^[+-]/.test(arg)) ? undefined : "date は表示だけ"),
  uniq: (args) => (args.every((arg) => arg.startsWith("-")) ? undefined : "uniq はパイプの中だけで使う"),
  sort: without(/^(-[a-zA-Z0-9]*o|--o|--co|--fi|-T|--te)/),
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

// 展開してよい変数の名前。大文字や _ を含む名前は環境変数のことがあり、下の名前は zsh が特別に扱う（path は PATH そのもの）。
const VARIABLE = /^([a-z][a-z0-9]*|[A-Z]|REPO|PR)$/;
const SPECIAL = new Set(
  "argc argv aliases builtins cdpath commands dirstack fignore fpath functions galiases histchars history historywords jobdirs jobstates jobtexts keymaps mailpath manpath modules nameddirs options parameters path patchars pipestatus prompt psvar reswords saliases signals status sysparams termcap terminfo userdirs usergroups watch widgets".split(" "),
);
// ほかの柵は展開する前の文を読む。値で置き場の名前、コマンド、フラグを組み立てられないように、for の一覧と代入の値は数字だけにする。
const VALUE = /^[0-9]+$/;
// for の中の最初のコマンドは do に続くので、ほかの柵には名前が do に見える。cd のように名前で追うコマンドは入れない。
const IN_LOOP: ReadonlySet<string> = new Set(["gh", "git", "echo", "jq", "grep", "head", "tail", "wc"]);
const EXPANSION_LIMIT = 200;

type Unrolled = { words: string[]; inLoop: boolean };
type Run = { variables: Map<string, string>; commands: Unrolled[]; expanded: boolean; steps: number };
type Expanded = { value: string } | { reason: string };

const plain = (word: Word | undefined) => {
  const [part, ...rest] = word ?? [];
  return part && rest.length === 0 && "text" in part && !part.quoted ? part.text : undefined;
};
const separated = (clause: Clause) => clause.before.every((operator) => operator === ";" || operator === "\n");
const assignable = (name: string) => VARIABLE.test(name) && !SPECIAL.has(name);

// joins は、変数をほかの文字とつないでよいか。引数をパスやフラグとして読まない echo だけ。
function expand(word: Word, run: Run, joins = false): Expanded {
  const parts = word.filter((part) => !("text" in part) || part.text !== "");
  let value = "";
  for (const part of parts) {
    if ("text" in part) {
      value += part.text;
      continue;
    }
    if (!joins && parts.length > 1) return { reason: `$${part.variable} はほかの文字とつなげず、1つの引数にする（echo では使える）` };
    const found = run.variables.get(part.variable);
    if (found === undefined) return { reason: `$${part.variable} の値が、同じ文の中で決まらない` };
    run.expanded = true;
    value += found;
  }
  return { value };
}

function number(word: Word, run: Run): Expanded {
  const expanded = expand(word, run);
  return "value" in expanded && !VALUE.test(expanded.value) ? { reason: "for の一覧と代入の値は、数字だけ" } : expanded;
}

function assignment(word: Word): { name: string; value: Word } | undefined {
  const [first, ...rest] = word;
  if (!first || !("text" in first) || first.quoted) return undefined;
  const match = /^([A-Za-z_]\w*)=/.exec(first.text);
  return match ? { name: match[1]!, value: [{ text: first.text.slice(match[0].length), quoted: false }, ...rest] } : undefined;
}

function doneOf(clauses: Clause[], start: number): number {
  let depth = 0;
  for (let i = start; i < clauses.length; i++) {
    const { words } = clauses[i]!;
    const head = plain(words[plain(words[0]) === "do" ? 1 : 0]);
    if (head === "for") depth++;
    else if (head === "done" && --depth === 0) return i;
  }
  return -1;
}

// start の位置の for を、値の数だけ本体を繰り返して開く。
function unrollLoop(clauses: Clause[], start: number, end: number, run: Run): string | undefined {
  const [, nameWord, inWord, ...items] = clauses[start]!.words;
  const name = plain(nameWord) ?? "";
  const first = clauses[start + 1]!;
  const last = clauses[end]!;
  if (plain(inWord) !== "in" || items.length === 0 || plain(first.words[0]) !== "do" || !separated(first) || !separated(last) || last.words.length !== 1) return "for は for n in 1 2; do …; done の形だけ読める";
  if (!assignable(name)) return `for の変数名 ${name} は使えない（小文字の名前にする）`;
  run.expanded = true;
  const body = [{ words: first.words.slice(1), before: first.before }, ...clauses.slice(start + 2, end)].filter((clause) => clause.words.length > 0);
  for (const item of items) {
    if (++run.steps > EXPANSION_LIMIT) return "繰り返しが多すぎて確かめられない";
    const expanded = number(item, run);
    if ("reason" in expanded) return expanded.reason;
    run.variables.set(name, expanded.value);
    const reason = unrollClauses(body, run, true);
    if (reason) return reason;
  }
  // ループの後の値は追わない。
  run.variables.delete(name);
  return undefined;
}

function unrollClauses(clauses: Clause[], run: Run, inLoop: boolean): string | undefined {
  for (let i = 0; i < clauses.length; i++) {
    const clause = clauses[i]!;
    if (++run.steps > EXPANSION_LIMIT) return "繰り返しが多すぎて確かめられない";
    if (plain(clause.words[0]) === "for") {
      const end = doneOf(clauses, i);
      if (end < 0) return "for に対応する done が無い";
      const reason = unrollLoop(clauses, i, end, run);
      if (reason) return reason;
      i = end;
      continue;
    }
    const assignments = clause.words.map(assignment);
    if (assignments.every((found) => found !== undefined)) {
      // && や || の後、パイプ、ループの中の代入は、値が残らないことがある。
      if (inLoop || !separated(clause) || clauses[i + 1]?.before.includes("|")) return "代入は、; か改行で区切った文の初めにだけ書ける";
      for (const { name, value } of assignments) {
        if (!assignable(name)) return `変数 ${name} への代入は使えない（小文字の名前にする）`;
        const expanded = number(value, run);
        if ("reason" in expanded) return expanded.reason;
        run.variables.set(name, expanded.value);
        run.expanded = true;
      }
      continue;
    }
    const words: string[] = [];
    for (const word of clause.words) {
      const expanded = expand(word, run, words[0] === "echo");
      if ("reason" in expanded) return expanded.reason;
      words.push(expanded.value);
    }
    run.commands.push({ words, inLoop });
  }
  return undefined;
}

// 変数と for を開いて、実際に動くコマンドを順に並べる。
function unroll(command: string): Run | { reason: string } {
  const parsed = parseWithVariables(command);
  if ("unreadable" in parsed) return { reason: `${parsed.unreadable}があり、読むだけのコマンドだと確かめられない` };
  const run: Run = { variables: new Map(), commands: [], expanded: false, steps: 0 };
  const reason = unrollClauses(parsed.clauses, run, false);
  return reason ? { reason } : run;
}

const quote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;

// 変数か for を使う文を、開いた後の文にする。開けない文と、使わない文は undefined。
// exact は、開いた値のとおりに動くと言えること。言えないときは、開く前の文も調べる。
// read、eval、export などは変数を書き換えるので、全部が読むコマンドの一覧にある形のときだけ言える。
export function unrolledCommand(command: string): { text: string; exact: boolean } | undefined {
  const result = unroll(command);
  if ("reason" in result || !result.expanded) return undefined;
  return { text: result.commands.map(({ words }) => words.map(quote).join(" ")).join("\n"), exact: result.commands.every(({ words }) => segmentViolation(words) === undefined) };
}

export function writeViolation(command: string, extras: Extras = {}): string | undefined {
  const result = unroll(command);
  if ("reason" in result) return result.reason;
  for (const { words, inLoop } of result.commands) {
    if (inLoop && !IN_LOOP.has(words[0]!)) return `for の中で使えるのは ${[...IN_LOOP].join("、")} だけ`;
    const reason = segmentViolation(words, extras);
    if (reason) return reason;
  }
  return undefined;
}

// home が無いときは、agy を通さない。
export function denyReadOnlyWrites(policy: Policy, tracker?: Tracker, home?: string): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash") return {};
    const bot = input.agent_type;
    const { access, scripts, tracker: reach, agy } = policy.of(bot);
    if (access !== "read" && access !== "manage") return {};
    const command = commandOf(input.tool_input);
    // マージの条件は authority.ts の hook が見る。
    if (access === "manage" && singleGh(command, "pr", "merge")) return {};
    const granted = agy !== undefined && home !== undefined ? { bin: agy, home } : undefined;
    if (granted && agyAllows(command, granted.bin, granted.home)) return {};
    const reason = writeViolation(command, { tracker: reach === "none" ? undefined : tracker, scripts });
    if (!reason) return {};
    const usage = granted && /\bagy\b/.test(command) ? `。${agyUsage(granted.bin, granted.home)}` : "";
    return deny(`${reason}。${bot} は読むだけの bot。読むコマンドは、コマンド置換、環境変数、ファイルへのリダイレクトを使わない形で打つ（for の一覧と変数の値は、数字なら使える）。書き込みは別の書き方で回避せず、できなかったこととして報告する${usage}`);
  };
}
