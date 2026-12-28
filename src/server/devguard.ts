import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import type { Policy } from "./access.ts";
import { isInside } from "./guard.ts";
import { checkGh, singleGh } from "./readonly.ts";
import { verifyWorktreeName, verifyWorktreeOf, workRoot } from "./workplace.ts";

type Role = "implement" | "verify";

const PROTECTED = /^(refs\/heads\/)?(main|master|develop|trunk|production|gh-pages|release.*)$/;
const GH_WRITES: Record<Role, ReadonlySet<string>> = {
  implement: new Set(["pr create", "pr edit", "pr comment", "issue create", "issue edit", "issue comment", "repo clone"]),
  verify: new Set(),
};
const WRAPPERS = new Set(["env", "command", "nohup", "exec", "time", "caffeinate", "timeout", "sudo", "xargs"]);
const SHELLS = new Set(["bash", "sh", "zsh"]);
export const TEXT_COMMANDS = new Set(["echo", "printf", "cat", "grep", "rg", "ls", "cd", "find", "sed", "awk", "head", "tail", "jq", "mkdir", "cp", "mv", "rm", "touch"]);

// 引用符の中の文字は区切りとして読まない。コミットの文や PR の本文に書いた語を、コマンドと取り違えないため。
export function looseCommands(command: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word: string | undefined;
  const endWord = () => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if (char === "'" || char === '"') {
      word ??= "";
      for (i++; i < command.length && command[i] !== char; i++) {
        if (char === '"' && command[i] === "\\") i++;
        else if (char === '"' && (command[i] === "`" || command.startsWith("$(", i))) {
          const inner = substitution(command, i);
          commands.push(...looseCommands(inner.text));
          word += command.slice(i, inner.end);
          i = inner.end - 1;
          continue;
        }
        word += command[i] ?? "";
      }
    } else if (char === "\\") {
      i++;
      if (command[i] !== "\n") word = (word ?? "") + (command[i] ?? "");
    } else if (/[;|&\n(){}`]/.test(char)) endCommand();
    else if (/\s/.test(char)) endWord();
    else word = (word ?? "") + char;
  }
  endCommand();
  return commands.flatMap(unwrap);
}

// 二重引用符の中でも、コマンド置換はシェルが実行する。
function substitution(command: string, start: number): { text: string; end: number } {
  if (command[start] === "`") {
    const close = command.indexOf("`", start + 1);
    const end = close < 0 ? command.length : close;
    return { text: command.slice(start + 1, end), end: end + 1 };
  }
  let depth = 0;
  for (let i = start + 1; i < command.length; i++) {
    if (command[i] === "(") depth++;
    if (command[i] === ")" && --depth === 0) return { text: command.slice(start + 2, i), end: i + 1 };
  }
  return { text: command.slice(start + 2), end: command.length };
}

function unwrap(words: string[]): string[][] {
  let rest = words;
  for (;;) {
    const [first = "", ...tail] = rest;
    if (/^[A-Za-z_]\w*=/.test(first) || first === "$") rest = tail;
    else if (WRAPPERS.has(first)) {
      const next = tail.findIndex((word) => !/^(-|\d+[smh]?$)/.test(word) && !/^[A-Za-z_]\w*=/.test(word));
      if (next < 0) return [];
      rest = tail.slice(next);
    } else break;
  }
  if (rest.length === 0) return [];
  const script = SHELLS.has(rest[0]!) ? rest.findIndex((word) => /^-[a-z]*c$/.test(word)) : -1;
  if (script > 0) return looseCommands(rest[script + 1] ?? "");
  if (rest[0] === "eval") return looseCommands(rest.slice(1).join(" "));
  return [rest];
}

function gitViolation(args: string[], role: Role): string | undefined {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) i += args[i] === "-C" || args[i] === "-c" ? 2 : 1;
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (role === "verify" && ["push", "commit", "merge", "rebase", "reset", "clean", "stash"].includes(sub ?? "")) return `検証する bot は git ${sub} をしない`;
  if (sub === "worktree" && rest[0] === "remove") return "worktree を消さない";
  if (sub === "branch" && rest.some((arg) => /^(-[a-zA-Z]*[dD]|--delete)/.test(arg))) return "ブランチを消さない";
  if (sub !== "push") return undefined;
  const flags = rest.filter((arg) => arg.startsWith("-"));
  const [remote, ...refs] = rest.filter((arg) => !arg.startsWith("-"));
  const odd = flags.find((flag) => !/^(-u|--set-upstream|-q|--quiet|-v|--verbose|-n|--dry-run|--porcelain)$/.test(flag));
  if (odd) return `git push に ${odd} を付けない`;
  if (remote === undefined || refs.length === 0) return "git push は、送るブランチの名前を書いた形（git push -u origin <ブランチ>）だけにする";
  for (const ref of refs) {
    if (ref.startsWith("+")) return "強制の push をしない";
    if (!/^[\w./-]+$/.test(ref) || ref === "HEAD") return `push 先のブランチを ${ref} から読めない。ブランチの名前をそのまま書く`;
    if (PROTECTED.test(ref)) return `${ref} へ直接 push しない`;
  }
  return undefined;
}

export function devViolation(command: string, role: Role): string | undefined {
  for (const [path = "", ...args] of looseCommands(command)) {
    const name = path.split("/").at(-1)!;
    if (name === "git") {
      const reason = gitViolation(args, role);
      if (reason) return reason;
    } else if (name === "gh") {
      if (GH_WRITES[role].has(`${args[0]} ${args[1]}`)) continue;
      const reason = checkGh(args);
      if (reason) return reason;
    } else if (!TEXT_COMMANDS.has(name) && args.some((arg) => /^(deploy|publish)(:|$)/.test(arg))) {
      return `${name} でのデプロイや公開をしない`;
    }
  }
  return undefined;
}

// 名前が呼び出しごとに違わないと、同じ PR を検証するほかの1体と同じ場所を使う。
export function verifyWorktreeViolation(command: string, id: string | undefined): string | undefined {
  for (const [name = "", ...args] of looseCommands(command)) {
    const at = args.indexOf("worktree");
    if (basename(name) !== "git" || at < 0 || args[at + 1] !== "add") continue;
    const path = args.slice(at + 2).find((arg) => !arg.startsWith("-")) ?? "";
    if (id === undefined || verifyWorktreeOf(basename(path)) !== id || !dirname(path).endsWith(".wt")) {
      return `検証の worktree は <repo>.wt/${verifyWorktreeName("<番号>", id ?? "<呼び出しのID>")} に --detach で作る（形を直す）`;
    }
  }
  return undefined;
}

// 本体の checkout は本人とほかのエージェントが使っているので、書いてよいのは worktree と作業の置き場だけ。
export function writableByWorker(target: string, cwd: string, space: string, projectsDir: string): boolean {
  const path = resolve(cwd, target);
  if (isInside(workRoot(space), path, cwd)) return true;
  if (isInside(projectsDir, path, cwd)) return /^\/[^/]+\.wt\/[^/]+\/./.test(path.slice(resolve(projectsDir).length));
  return [tmpdir(), "/tmp"].some((root) => isInside(root, path, cwd));
}

export function denyDevWorker(policy: Policy, space: string, projectsDir: string, self?: string): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const role = policy.of(input.agent_type).access;
    if (role !== "implement" && role !== "verify") return {};
    if (input.tool_name !== "Bash" && !/^(Write|Edit|NotebookEdit)$/.test(input.tool_name)) return {};
    const toolInput = input.tool_input as { command?: unknown; file_path?: unknown; notebook_path?: unknown };
    let reason: string | undefined;
    if (input.tool_name === "Bash") {
      const command = String(toolInput.command ?? "");
      // 新しい repo を作る条件は authority.ts の hook が見る。
      if (role !== "implement" || !singleGh(command, "repo", "create")) reason = devViolation(command, role);
      if (role === "verify") reason ??= verifyWorktreeViolation(command, input.agent_id ?? self);
    }
    else if (role === "verify") reason = "検証する bot はファイルを書き換えない";
    else {
      const target = String(toolInput.file_path ?? toolInput.notebook_path ?? "");
      if (!writableByWorker(target, input.cwd, space, projectsDir)) reason = `${target} は worktree（${projectsDir}/<repo>.wt/<名前>/）の外`;
    }
    if (!reason) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `CoS の決まりで止めた: ${reason}。別の書き方で回避せず、できなかったこととして報告する`,
      },
    };
  };
}
