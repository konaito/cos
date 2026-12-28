import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { looseCommands } from "./devguard.ts";
import { findPath, isInside, mentionsPath } from "./guard.ts";
import { updateDir } from "./updatefiles.ts";

const RUNNERS = new Set(["bun", "bunx", "node", "deno", "npm", "pnpm", "yarn"]);
// macOS のファイル名は、大文字と小文字を区別しない。
const UPDATER = /\/scripts\/update(\/|$)/i;
const UPDATER_FILE = /\/scripts\/update\/[\w-]+\.ts$/i;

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
    // script は、端末を作って後ろのコマンドを動かす。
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

export function denyUpdateAccess(home: string): HookCallback {
  const dir = updateDir(home);
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const { command, file_path, notebook_path, path } = input.tool_input as Record<string, unknown>;
    const target = String(file_path ?? notebook_path ?? path ?? "");
    const touches = input.tool_name === "Bash" ? runsUpdater(String(command ?? ""), input.cwd) || pointsInside(String(command ?? ""), dir, input.cwd) : target !== "" && within(dir, target, input.cwd);
    if (!touches) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `CoS の決まりで止めた: サーバーの更新の指示と状態（${dir}）、更新役のコマンド（scripts/update/、bun run updater）は、持ち主と更新役だけが使う。bot は読み書きも実行もしない。別の書き方で回避せず、できなかったこととして報告する`,
      },
    };
  };
}
