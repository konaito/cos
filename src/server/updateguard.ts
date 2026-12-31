import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { looseCommands, parseWithVariables, type Word } from "./commands.ts";
import { refuseFinal, refuseFixable } from "./hooks.ts";
import { findPath, isInside, isKept, mentionsPath, realOrSelf } from "./paths.ts";
import { writeViolation } from "./readonly.ts";
import { updateDir } from "./updatefiles.ts";

const RUNNERS = new Set(["bun", "bunx", "node", "deno", "npm", "pnpm", "yarn"]);
// macOS のファイル名は、大文字と小文字を区別しない。
const UPDATER = /\/scripts\/update(\/|$)/i;
const UPDATER_FILE = /\/scripts\/update\/[\w-]+\.ts$/i;
// 置き場の直下の状態だけ。下のフォルダには、確かめ用の複製と依存が入る。
const STATE_FILE = /^(status|state|server-\d+)\.json$/;
const SERVER_FILES = "server-*.json";
// cd と git は相対パスの起点を変えるので、入れない。
const STATE_READERS = new Set(["cat", "head", "tail", "wc", "ls", "stat", "jq", "grep", "echo"]);
const PLAIN_FLAG = /^(-|--|-[A-Za-z0-9]+)$/;
const STATE_FLAG_BANS: Record<string, RegExp> = { grep: /[dfrR]/, jq: /[fL]/, ls: /R/ };
// jq のフィルターは、この語でファイルを読み込める。
const JQ_LOADS = /\b(import|include|modulemeta)\b/;
const SEARCH_FLAGS: Record<string, RegExp> = {
  rg: /^-[inlwcovxqHhsSFPNeABCmgtuI0-9]+$/,
  grep: /^-[inlwcovxqHhsFEPreABCmILa0-9]+$/,
  "git grep": /^-[inlwcvqhHFEPeABCmpWIo0-9]+$/,
  "git log": /^-[inE0-9]+$/,
};
const LONG_SEARCH_FLAG =
  /^--(glob|type|type-not|include|exclude|exclude-dir|line-number|ignore-case|smart-case|fixed-strings|extended-regexp|word-regexp|only-matching|count|files|files-with-matches|files-without-match|recursive|hidden|no-ignore|heading|no-heading|context|after-context|before-context|max-count|color|regexp|oneline|all|grep|author|since|until|format|pretty|stat)(=.*)?$/;
const PIPE_TAILS = new Set(["head", "tail", "wc"]);
const PIPE_FLAG = /^-[nclqv0-9]+$/;
const UP = /(^|\/)\.\.(\/|$)/;

const expand = (word: string) => word.replace(/^(~|\$HOME|\$\{HOME\})(?=$|\/)/, homedir());
const within = (dir: string, target: string, cwd: string) => isInside(dir.toLowerCase(), target.toLowerCase(), cwd.toLowerCase());

// コマンドの区切りごとの語と、そこで相対パスの起点になり得るディレクトリ。cd は順にたどる。
// かっこの中の cd は外に効かないので、移る前の場所も残し、最初の場所から移った形も数える。
function walk(command: string, cwd: string): { words: string[]; dirs: string[] }[] {
  const dirs = new Set([resolve(cwd)]);
  let here = resolve(cwd);
  const enter = (target: string) => {
    here = resolve(here, expand(target));
    dirs.add(here).add(resolve(cwd, expand(target)));
  };
  return looseCommands(command).map((segment) => {
    const words = segment[0] === "builtin" ? segment.slice(1) : segment;
    const [name] = words;
    if (name === "cd" || name === "pushd") enter(words.slice(1).find((word) => !word.startsWith("-")) ?? "~");
    // --cwd と env -C は、その区切りだけ起点を変える。env は外されて、移る先が先頭に残る。
    const runner = words.findIndex((word) => RUNNERS.has(basename(word)));
    const moved = words.flatMap((word, index) => (word === "--cwd" ? (words[index + 1] ?? []) : word.startsWith("--cwd=") ? word.slice(6) : index < runner ? word : []));
    const local = moved.flatMap((target) => [...dirs].map((dir) => resolve(dir, expand(target))));
    return { words, dirs: [...dirs, ...local] };
  });
}

// 更新役のコマンドを動かす形。変数やスクリプトの中に隠した形は見えない。
function runsUpdater(command: string, cwd: string): boolean {
  return walk(command, cwd).some(({ words, dirs }) => {
    const points = (word: string, pattern: RegExp) => dirs.some((dir) => pattern.test(resolve(dir, expand(word))));
    const runner = words.findIndex((word) => RUNNERS.has(basename(word)));
    if (runner !== -1) return words.slice(runner + 1).some((word) => word === "updater" || points(word, UPDATER));
    const run = words.filter((word) => !/^\w+=/.test(word) && word !== "env");
    // script は、ターミナルを作って後ろのコマンドを動かす。
    const candidates = run[0] === "script" ? run.slice(1) : run.slice(0, 1);
    return candidates.some((word) => word.includes("/") && points(word, UPDATER_FILE));
  });
}

function pointsInside(command: string, dir: string, cwd: string): boolean {
  if (mentionsPath(command, dir) || findPath(command, cwd, (path) => within(dir, path, "/")) !== undefined) return true;
  // findPath は変数を含む語と、続けた cd を読まないので、ここで見る。
  return walk(command, cwd).some(({ words, dirs }) => {
    if (dirs.some((from) => within(dir, from, "/"))) return true;
    return words
      .flatMap((word) => word.split(/[=<>]/))
      .filter((word) => word.toLowerCase().includes("update"))
      .some((word) => dirs.some((from) => within(dir, expand(word), from)));
  });
}

const isDir = (dir: string, path: string) => realOrSelf(path).toLowerCase() === realOrSelf(dir).toLowerCase();

function isStateFile(dir: string, target: string, cwd: string): boolean {
  const real = realOrSelf(resolve(cwd, target));
  return STATE_FILE.test(basename(real)) && isDir(dir, dirname(real));
}

const quote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;

const textOf = (word: Word) => word.map((part) => ("text" in part ? part.text : "")).join("");
const hasGlob = (word: Word) => word.some((part) => !part.quoted && "text" in part && /[*?[^#]/.test(part.text));
// ~名前、~+、先頭の = は、zsh が別の場所に開く。
const opensElsewhere = (word: Word) => !word[0]!.quoted && /^[~=]/.test(textOf(word));

function searchesOnly(command: string, dir: string, cwd: string): boolean {
  const parsed = parseWithVariables(command);
  if ("unreadable" in parsed) return false;
  const froms = [...new Set(walk(command, cwd).flatMap(({ dirs }) => dirs))];
  const reaches = (path: string, bases: string[]) =>
    bases.some((from) => {
      const target = resolve(from, path);
      return isKept(dir, target, "/") || (existsSync(target) && isKept(target, dir, "/"));
    });
  return parsed.clauses.every(({ words, before }) => {
    if (words.some((word) => word.some((part) => !("text" in part)) || opensElsewhere(word) || hasGlob(word) || UP.test(textOf(word)))) return false;
    const [name = "", ...args] = words.map(textOf);
    if (name === "echo") return true;
    if (name === "cd") return args.length === 1 && !args[0]!.startsWith("-") && !reaches(args[0]!, froms);
    if (PIPE_TAILS.has(name)) return before.includes("|") && args.every((arg, index) => PIPE_FLAG.test(arg) || (/^\d+$/.test(arg) && /^-[nc]$/.test(args[index - 1] ?? "")));
    let command = name;
    let rest = args;
    let bases = froms;
    if (name === "git") {
      if (rest[0] === "-C") {
        bases = froms.map((from) => resolve(from, rest[1] ?? ""));
        rest = rest.slice(2);
      }
      if (rest[0] === "--no-pager") rest = rest.slice(1);
      command = `git ${rest[0]}`;
      rest = rest.slice(1);
    }
    const flags = Object.hasOwn(SEARCH_FLAGS, command) ? SEARCH_FLAGS[command]! : undefined;
    if (flags === undefined || reaches(".", bases)) return false;
    const end = rest.indexOf("--");
    return rest.every((arg, index) => {
      if ((end !== -1 && index > end) || !arg.startsWith("-")) return !reaches(arg, bases);
      if (index === end) return true;
      if (!flags.test(arg) && !LONG_SEARCH_FLAG.test(arg)) return false;
      const value = arg.indexOf("=");
      return value === -1 || !reaches(arg.slice(value + 1), bases);
    });
  });
}

function readsStateOnly(command: string, dir: string, cwd: string): boolean {
  if (writeViolation(command) !== undefined) return false;
  const parsed = parseWithVariables(command);
  if ("unreadable" in parsed) return false;
  const rest: string[] = [];
  for (const { words } of parsed.clauses) {
    const name = textOf(words[0]!);
    if (!STATE_READERS.has(name)) return false;
    const kept: string[] = [];
    for (const word of words) {
      if (word.some((part) => !("text" in part))) return false;
      const text = textOf(word);
      if (opensElsewhere(word)) return false;
      if (name !== "echo" && text.startsWith("-") && (!PLAIN_FLAG.test(text) || STATE_FLAG_BANS[name]?.test(text))) return false;
      if (name === "jq" && JQ_LOADS.test(text)) return false;
      const glob = word.some((part) => !part.quoted && "text" in part && /[*?[]/.test(part.text));
      if (glob && !(basename(text) === SERVER_FILES && isDir(dir, resolve(cwd, dirname(text))))) return false;
      const hidden = glob || isStateFile(dir, text, cwd) || (name === "ls" && isDir(dir, resolve(cwd, text)));
      if (name !== "echo" && !hidden && (UP.test(text) || isKept(dir, text, cwd))) return false;
      kept.push(hidden ? "x" : quote(text));
    }
    rest.push(kept.join(" "));
  }
  return !pointsInside(rest.join(" ; "), dir, cwd);
}

export function denyUpdateAccess(home: string): HookCallback {
  const dir = updateDir(home);
  const rule = `サーバーの更新の指示と状態（${dir}）の書き換えと、更新役のコマンド（scripts/update/、bun run updater）の実行は、持ち主と更新役だけができます。bot が読めるのは、直下の状態のファイル（status.json、state.json、server-<ポート>.json）だけです`;
  const verdict = (tool: string, input: Record<string, unknown>, cwd: string): "final" | "fixable" | undefined => {
    if (tool === "Bash") {
      const command = String(input.command ?? "");
      const reads = writeViolation(command) === undefined;
      const runs = runsUpdater(command, cwd);
      if (runs && !reads) return "final";
      if (!pointsInside(command, dir, cwd)) return runs && !searchesOnly(command, dir, cwd) ? "final" : undefined;
      if (readsStateOnly(command, dir, cwd)) return undefined;
      return reads ? "fixable" : "final";
    }
    const target = String(input.file_path ?? input.notebook_path ?? input.path ?? "");
    // Glob は名前を返すだけで、中身を出さない。
    if (target === "" || tool === "Glob" || !within(dir, target, cwd)) return undefined;
    if (tool !== "Read" && tool !== "Grep") return "final";
    const opened = String((tool === "Read" ? input.file_path : input.path) ?? "");
    return isStateFile(dir, opened, cwd) ? undefined : "final";
  };
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const found = verdict(input.tool_name, input.tool_input as Record<string, unknown>, input.cwd);
    if (found === undefined) return {};
    return found === "final" ? refuseFinal(rule) : refuseFixable(`${rule}。状態のファイルを読むときは、Read か、絶対パスを渡した cat、jq で読んでください（形を直す）`);
  };
}
