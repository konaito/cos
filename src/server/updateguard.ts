import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { looseCommands, parseWithVariables, type Word } from "./commands.ts";
import { refuseFinal, refuseFixable } from "./hooks.ts";
import { findPath, isInside, mentionsPath, realOrSelf } from "./paths.ts";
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
// 状態と一緒に書けるのは、値を付けない短いフラグだけ。ファイルを取る文字と、下のフォルダをたどる文字も外す。
const PLAIN_FLAG = /^(-|--|-[A-Za-z0-9]+)$/;
const STATE_FLAG_BANS: Record<string, RegExp> = { grep: /[dfrR]/, jq: /[fL]/, ls: /R/ };
// jq のフィルターは、この語でファイルを読み込める。
const JQ_LOADS = /\b(import|include|modulemeta)\b/;
// 更新役の名前を検索語に並べた読みに使えるコマンドと、フラグ。
const SEARCHERS = new Set(["rg", "grep", "git", "cat", "head", "tail", "wc", "ls", "cd", "echo"]);
const SEARCH_FLAG = /^(-|--|-[A-Za-eg-z0-9]+|--[A-Za-z][\w-]*(=.*)?)$/;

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
// ~名前 と ~+ は、zsh が別の場所に開く。
const opensElsewhere = (word: Word) => !word[0]!.quoted && textOf(word).startsWith("~");

// 読むだけのコマンドのうち、置き場のファイルに届き得ないと言える検索。置き場より上は、たどると中まで読む。
function searchesOnly(command: string, dir: string, cwd: string): boolean {
  const parsed = parseWithVariables(command);
  if ("unreadable" in parsed) return false;
  const froms = [...new Set(walk(command, cwd).flatMap(({ dirs }) => dirs))];
  const above = (path: string, bases = froms) =>
    bases.some((from) => {
      const parts = path.split("/");
      const wild = parts.findIndex((part) => /[*?[]/.test(part));
      const fixed = (wild === -1 ? parts : parts.slice(0, wild)).join("/");
      const target = resolve(from, fixed || (path.startsWith("/") ? "/" : "."));
      return target === "/" || within(target, dir, "/");
    });
  return parsed.clauses.every(({ words }) => {
    if (words.some((word) => word.some((part) => !("text" in part)))) return false;
    const [name = "", ...args] = words.map(textOf);
    if (!SEARCHERS.has(name)) return false;
    if (name === "echo") return true;
    // git の -C は、後ろのパスの起点を変える。重ねた形は追わない。
    const moves = name === "git" ? args.flatMap((arg, index) => (arg === "-C" ? [args[index + 1] ?? ""] : [])) : [];
    if (moves.length > 1) return false;
    const bases = moves.length === 0 ? froms : froms.map((from) => resolve(from, moves[0]!));
    if (words.some(opensElsewhere) || above(".", bases)) return false;
    return args.every((arg) => (arg.startsWith("-") ? SEARCH_FLAG.test(arg) && !arg.split("=").slice(1).some((value) => above(value, bases)) : !above(arg, bases)));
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
      kept.push(hidden ? "x" : quote(text));
    }
    rest.push(kept.join(" "));
  }
  return !pointsInside(rest.join(" ; "), dir, cwd);
}

export function denyUpdateAccess(home: string): HookCallback {
  const dir = updateDir(home);
  const rule = `サーバーの更新の指示と状態（${dir}）の書き換えと、更新役のコマンド（scripts/update/、bun run updater）の実行は、持ち主と更新役だけができます。bot が読めるのは、直下の状態のファイル（status.json、state.json、server-<ポート>.json）だけです`;
  // fixable は、読むだけの Bash で、形を替えれば状態を読めるもの。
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
    // 道具が開くほうの項目で見る。
    const opened = String((tool === "Read" ? input.file_path : input.path) ?? "");
    return isStateFile(dir, opened, cwd) ? undefined : "final";
  };
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const found = verdict(input.tool_name, input.tool_input as Record<string, unknown>, input.cwd);
    if (found === undefined) return {};
    return found === "final" ? refuseFinal(rule) : refuseFixable(`${rule}。状態のファイルを読むときは、Read か、絶対パスを渡した cat、jq に形を直すと通ります`);
  };
}
