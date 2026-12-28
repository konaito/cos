import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { homedir } from "node:os";
import { basename } from "node:path";
import { looseCommands } from "./devguard.ts";
import { findPath, isInside, mentionsPath } from "./guard.ts";
import { updateDir } from "./updatefiles.ts";

const RUNNERS = new Set(["bun", "bunx", "node", "deno"]);
const UPDATER = /(^|\/)scripts\/update\//;

// 更新役のコマンドを動かす形。変数やスクリプトの中に隠した形は見えない。
function runsUpdater(command: string): boolean {
  const segments = looseCommands(command);
  const entered = segments.some(([name, dir = ""]) => (name === "cd" || name === "pushd") && /(^|\/)scripts\/update(\/|$)/.test(dir));
  return segments.some((words) => {
    const runner = words.findIndex((word) => RUNNERS.has(basename(word)));
    if (runner !== -1) return entered || words.slice(runner + 1).some((word) => word === "updater" || UPDATER.test(word));
    const [first = ""] = words.filter((word) => !/^\w+=/.test(word) && word !== "env");
    return /(^|\/)scripts\/update\/[\w-]+\.ts$/.test(first) || (entered && /^\.\/[\w-]+\.ts$/.test(first));
  });
}

function pointsInside(command: string, dir: string, cwd: string): boolean {
  if (mentionsPath(command, dir) || findPath(command, cwd, (path) => isInside(dir, path, "/")) !== undefined) return true;
  // findPath は変数を含む語を飛ばすので、../update/$F の形をここで見る。
  return looseCommands(command)
    .flat()
    .flatMap((word) => word.split(/[=<>]/))
    .filter((word) => word.includes("update"))
    .some((word) => isInside(dir, word.replace(/^(~|\$HOME|\$\{HOME\})(?=\/)/, homedir()), cwd));
}

export function denyUpdateAccess(home: string): HookCallback {
  const dir = updateDir(home);
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const { command, file_path, notebook_path, path } = input.tool_input as Record<string, unknown>;
    const target = String(file_path ?? notebook_path ?? path ?? "");
    const touches = input.tool_name === "Bash" ? runsUpdater(String(command ?? "")) || pointsInside(String(command ?? ""), dir, input.cwd) : target !== "" && isInside(dir, target, input.cwd);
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
