import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { Policy } from "./access.ts";
import { parseSimpleCommands } from "./commands.ts";
import { commandOf, denyFinal, denyFixable, writeTarget } from "./hooks.ts";
import { findPathFromLocation, isInside, mentionsPath, onlyFromCwd, realOrSelf } from "./paths.ts";
import { segmentViolation, writeViolation } from "./readonly.ts";
import { projectsDir } from "./transcript.ts";
import { runningDir } from "./workplace.ts";

const REF = /^\w[\w./-]*$/;

function preparesWorktree([name, flag, dir = "", sub, ...args]: string[], root: string): boolean {
  if (name !== "git" || flag !== "-C" || !isAbsolute(dir) || realOrSelf(resolve(dir)) !== realOrSelf(resolve(root))) return false;
  if (sub === "fetch") {
    const [remote, ref = "main", ...extra] = args[0] === "-q" ? args.slice(1) : args;
    return remote === "origin" && REF.test(ref) && extra.length === 0;
  }
  if (sub !== "worktree" || args[0] !== "add") return false;
  const [path = "", ref = "", ...extra] = args[1] === "-b" && REF.test(args[2] ?? "") ? args.slice(3) : args[1] === "--detach" ? args.slice(2) : [];
  return extra.length === 0 && REF.test(ref) && isAbsolute(path) && dirname(resolve(path)) === `${resolve(root)}.wt`;
}

// 本体の checkout から worktree を作るまでの操作だけを通す。cd で入ると、続くコマンドが本体を書き換えられる。
export function onlyPreparesWorktree(command: string, root: string): boolean {
  const parsed = parseSimpleCommands(command);
  if ("unreadable" in parsed) return false;
  return parsed.segments.every((segment) => {
    if (segment[0] === "cd" && isInside(root, segment[1] ?? "", "/")) return false;
    return segmentViolation(segment) === undefined || preparesWorktree(segment, root);
  });
}

export type Places = { agentsRoot: string; home: string; space: string; settingsFile: string; bashGuard?: string };

export const INSTRUCTION_FILES = ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".mcp.json"];
export const MEMORIES = ["agent-memory", "agent-memory-local"];

// Bash を包む台本。書くのはサーバーだけ。
export const confineScript = (home: string) => join(home, "confine.sh");

// 会話の記録の正本。同じ置き場の tool-results は、Claude Code が長い出力を bot に読ませるために使う。
function isTranscript(path: string): boolean {
  const root = realOrSelf(resolve(projectsDir()));
  const target = realOrSelf(resolve(path));
  return isInside(root, target, "/") && target.slice(root.length).split(sep)[3] !== "tool-results";
}

// 設定ファイル、会話の記録、Claude Code が作業場所から読む指示。書けると、bot が自分の権限や指示を変えられる。
// 画面で選んだ CoS と bot のプロバイダーとモデルの控え。書くのはサーバーだけ。
export const modelChoiceFile = (home: string) => join(home, "model-choice.json");

// cam のほかのプロバイダーの設定とログインの置き場。書けると、bot が次の起動の hook や道具を変えられる。
export const providersDir = (home: string) => join(home, "providers");

// 設定画面で書き換える前の版。中身は設定ファイルの写しなので、同じように守る。
export const settingsBackupDir = (home: string) => join(home, "config-backups");

// 保存の下書きの名前の頭。rename で置き換えるので、設定ファイルの実体の隣に置く。
export const settingsDraftPrefix = (settingsFile: string) => `${realOrSelf(resolve(settingsFile))}.tmp-`;

export function isProtected(path: string, { agentsRoot, home, space, settingsFile }: Places): boolean {
  const inside = (root: string) => isInside(root, path, "/");
  if (realOrSelf(resolve(path)).toLowerCase().startsWith(settingsDraftPrefix(settingsFile).toLowerCase())) return true;
  if (inside(agentsRoot) || inside(settingsFile) || inside(modelChoiceFile(home)) || inside(providersDir(home)) || inside(settingsBackupDir(home)) || inside(confineScript(home)) || inside(join(home, "conversations")) || isTranscript(path) || inside(runningDir(home)) || inside(join(home, ".claude"))) return true;
  if (INSTRUCTION_FILES.some((name) => inside(join(space, name)) || inside(join(home, name)))) return true;
  return inside(join(space, ".claude")) && !MEMORIES.some((name) => inside(join(space, ".claude", name)));
}

// 指示の置き場。包みの中の Bash は、文の形に関係なくここを開けない。
const isInstruction = (path: string, { space }: Places) => [...INSTRUCTION_FILES, ".claude"].some((name) => isInside(join(space, name), path, "/"));

export function denyAgentsDirWrites(policy: Policy, places: Places, confines: (command: string) => boolean = () => false): HookCallback {
  const { agentsRoot } = places;
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    if (input.tool_name === "Bash") {
      const command = commandOf(input.tool_input);
      const { access } = policy.of(input.agent_type);
      // 読むだけの bot の Bash は denyReadOnlyWrites が書き込みを止めるので、この repo の進み具合も読める。
      if (access === "read" || access === "manage") return {};
      const found = findPathFromLocation(command, input.cwd, (path) => isProtected(path, places));
      const guessed = found !== undefined && !found.certain && onlyFromCwd(command, input.cwd, (path) => isProtected(path, places), (path) => isInstruction(path, places));
      const hit = guessed && confines(command) ? undefined : found?.path;
      if (hit !== undefined && !isInside(agentsRoot, hit, "/")) return denyFinal(`${hit} は CoS の設定、記録、指示の保存先です。bot は Bash でここを指定できません`);
      if (hit === undefined && !mentionsPath(command, agentsRoot)) return {};
      if (access === "implement" || access === "verify") {
        if (onlyPreparesWorktree(command, agentsRoot)) return {};
        return denyFixable(`${agentsRoot} は bot の定義とサーバーのコードがある本体の checkout です。Bash でここを指定してよいのは、読むコマンドと、git -C ${agentsRoot} fetch origin、git -C ${agentsRoot} worktree add -b <ブランチ> ${agentsRoot}.wt/<名前> origin/main（検証は --detach <パス> <SHA>）だけです。cd で入らず、変数を使わず、ほかの操作とつなげずに実行してください（形を直す）。書き換えは worktree の中で行ってください`);
      }
      const place = `${agentsRoot} は bot の定義とサーバーのコードがある場所です。bot はここを書き換えられません。Bash ではこの場所を指定せず、読むなら Read を使ってください`;
      return writeViolation(command) === undefined ? denyFixable(`${place}（形を直す: Read でファイルを読む）`) : denyFinal(place);
    }
    const target = writeTarget(input.tool_input);
    if (!/^(Write|Edit|NotebookEdit)$/.test(input.tool_name) || target === "" || !isProtected(isAbsolute(target) ? target : resolve(input.cwd, target), places)) return {};
    return denyFinal(`${target} は bot の定義、サーバーのコード、CoS の設定がある場所です。bot はここを書き換えられません`);
  };
}
