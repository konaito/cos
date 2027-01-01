import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { Policy } from "./access.ts";
import { RUNNING_DIR } from "./agents.ts";
import { denyFixable } from "./hooks.ts";
import { findPath, isInside } from "./paths.ts";
import { writeViolation } from "./readonly.ts";
import { work } from "./stalls.ts";

const runDir = (memoryDir: string, id: string) => join(memoryDir, RUNNING_DIR, id);
const memoryCopy = (memoryDir: string, id: string) => join(runDir(memoryDir, id), "mine");
const baseCopy = (memoryDir: string, id: string) => join(runDir(memoryDir, id), "base");

export function openMemory(memoryDir: string, id: string): string {
  mkdirSync(memoryDir, { recursive: true });
  const copy = memoryCopy(memoryDir, id);
  for (const to of [baseCopy(memoryDir, id), copy]) {
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(memoryDir)) {
      if (entry !== RUNNING_DIR) cpSync(join(memoryDir, entry), join(to, entry), { recursive: true });
    }
  }
  return copy;
}

// 更新で止まった bot の写し。取り直すと、書きかけの記憶が消える。
export function keptMemory(memoryDir: string, id: string): string | undefined {
  const copy = memoryCopy(memoryDir, id);
  return existsSync(copy) ? copy : undefined;
}

export function leftoverMemories(memoryDir: string): string[] {
  const running = join(memoryDir, RUNNING_DIR);
  return existsSync(running) ? readdirSync(running) : [];
}

function filesIn(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)));
}

const textOf = (path: string) => {
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  return text === "" || text.endsWith("\n") ? text : `${text}\n`;
};

// 両方が変えた所は、両方の行を残す。
function mergeText(current: string, base: string, mine: string, scratch: string): string {
  if (current === base || current === mine) return mine;
  const paths = (["current", "base", "mine"] as const).map((name) => join(scratch, `merge-${name}`));
  for (const [i, text] of [current, base, mine].entries()) writeFileSync(paths[i]!, text);
  if (Bun.which("git")) {
    const merged = work("memory-merge", () => Bun.spawnSync(["git", "merge-file", "-p", "--union", ...paths], { stdout: "pipe", stderr: "ignore" }));
    if (merged.exitCode === 0) return merged.stdout.toString();
  }
  const known = new Set([...current.split("\n"), ...base.split("\n")]);
  return current + mine.split("\n").filter((line) => !known.has(line)).map((line) => `${line}\n`).join("");
}

// 途中で待たないので、同じサーバーの中では、まとめている間にほかの1体の分が挟まらない。
export function mergeMemory(memoryDir: string, id: string): void {
  const run = runDir(memoryDir, id);
  if (!existsSync(run)) return;
  const [base, mine] = [baseCopy(memoryDir, id), memoryCopy(memoryDir, id)];
  for (const file of existsSync(mine) ? filesIn(mine) : []) {
    const [before, after] = [textOf(join(base, file)), textOf(join(mine, file))];
    if (before === after) continue;
    const target = join(memoryDir, file);
    const written = join(run, "merged");
    writeFileSync(written, mergeText(textOf(target), before, after, run));
    mkdirSync(dirname(target), { recursive: true });
    renameSync(written, target);
  }
  rmSync(run, { recursive: true, force: true });
}

// 元の記憶に直に書くと、同時に動く同じ名前の bot の追記を消せる。書けるのは、この呼び出しの写しだけにする。
export function guardMemory(policy: Policy, space: string, self?: string): HookCallback {
  const roots = ["agent-memory", "agent-memory-local"].map((name) => join(space, ".claude", name));
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const id = input.agent_id ?? self;
    const { memoryDir } = policy.of(input.agent_type);
    const copy = memoryDir !== undefined && id !== undefined ? memoryCopy(memoryDir, id) : undefined;
    const shared = (path: string) => roots.some((root) => isInside(root, path, "/")) && !(copy !== undefined && isInside(copy, path, "/"));
    const toolInput = input.tool_input as { command?: unknown; file_path?: unknown; notebook_path?: unknown };
    let hit: string | undefined;
    if (input.tool_name === "Bash") {
      const command = String(toolInput.command ?? "");
      hit = findPath(command, input.cwd, shared);
      if (hit !== undefined && writeViolation(command) === undefined) return {};
    } else if (/^(Write|Edit|NotebookEdit)$/.test(input.tool_name)) {
      const target = resolve(input.cwd, String(toolInput.file_path ?? toolInput.notebook_path ?? ""));
      if (shared(target)) hit = target;
    }
    if (hit === undefined) return {};
    return denyFixable(`${hit} は、同時に動くほかの bot と共有している記憶です。${copy ? `この呼び出し用のコピー ${copy}/ の中の同じ名前のファイルを Read してから書いてください（形を直す）。終わったときにサーバーが元の記憶へまとめます` : "この bot は記憶に書き込みません"}`);
  };
}
