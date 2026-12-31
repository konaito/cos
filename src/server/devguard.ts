import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import type { Policy } from "./access.ts";
import { reviewReply } from "./apiwrites.ts";
import { looseCommands, programOf, TEXT_COMMANDS, withoutMergedOutput } from "./commands.ts";
import { singleGh } from "./ghargs.ts";
import { commandOf, denyFixable, writeTarget } from "./hooks.ts";
import { isInside } from "./paths.ts";
import { checkGh } from "./readonly.ts";
import { verifyWorktreeName, verifyWorktreeOf, workRoot } from "./workplace.ts";

type Role = "implement" | "verify";

export const PROTECTED = /^(refs\/heads\/)?(main|master|develop|trunk|production|gh-pages|release.*)$/;
const GH_WRITES: Record<Role, ReadonlySet<string>> = {
  implement: new Set(["pr create", "pr edit", "pr comment", "issue create", "issue edit", "issue comment", "repo clone"]),
  verify: new Set(),
};
function gitViolation(args: string[], role: Role): string | undefined {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) i += args[i] === "-C" || args[i] === "-c" ? 2 : 1;
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (role === "verify" && ["push", "commit", "merge", "rebase", "reset", "clean", "stash"].includes(sub ?? "")) return `検証する bot は git ${sub} を実行できません`;
  // 持ち主が頼んだ削除は、実装する bot がする。git が断る物（未コミットの変更、未マージのコミット）は押し切らせない。
  const forced = rest.some((arg) => /^(-[a-zA-Z]*f|--f)/.test(arg));
  if (sub === "worktree" && rest[0] === "remove") {
    if (role === "verify") return "worktree を削除しないでください";
    if (forced) return "worktree を --force で削除しないでください";
    if (rest.some((arg) => verifyWorktreeOf(basename(arg)) !== undefined)) return "検証用の worktree は削除しないでください。サーバーが片付けます";
  }
  if (sub === "branch" && rest.some((arg) => /^(-[a-zA-Z]*[dD]|--delete)/.test(arg))) {
    if (role === "verify") return "ブランチを削除しないでください";
    if (forced || rest.some((arg) => /^-[a-zA-Z]*D/.test(arg))) return "ブランチを -D や --force で削除しないでください";
  }
  if (sub !== "push") return undefined;
  const flags = rest.filter((arg) => arg.startsWith("-"));
  const [remote, ...refs] = rest.filter((arg) => !arg.startsWith("-"));
  const odd = flags.find((flag) => !/^(-u|--set-upstream|-q|--quiet|-v|--verbose|-n|--dry-run|--porcelain)$/.test(flag));
  if (odd) return `git push に ${odd} を付けないでください`;
  if ([remote, ...refs].some((word) => /[<>]/.test(word ?? ""))) return "git push に、ファイルへの出力や入力の指定（リダイレクト）を付けないでください（形を直す: 指定を外して、git push -u origin <ブランチ> だけを単独で打つ）";
  if (remote === undefined || refs.length === 0) return "git push は、push するブランチの名前を書いた形だけにしてください（形を直す: git push -u origin <ブランチ>）";
  for (const ref of refs) {
    if (ref.startsWith("+")) return "強制 push をしないでください";
    // : と * は、消す、まとめて送る指定になるので、打ち直しを案内しない。
    if (!/^[\w./-]+$/.test(ref) || ref === "HEAD") return `push 先のブランチを ${ref} から読み取れません。ブランチの名前をそのまま書いてください${/[:*]/.test(ref) ? "" : "（形を直す）"}`;
    if (PROTECTED.test(ref)) return `${ref} へ直接 push しないでください`;
  }
  return undefined;
}

const ASSIGNMENT = /(?<![\w$-])([A-Za-z_]\w*)=("(?:[^"\\]|\\.)*"|'[^']*'|[^\s;&|()]*)/g;
const LOOP = /\bfor\s+([A-Za-z_]\w*)\s+in\s+([^;\n]*)/g;

// 台本の場所は V=…; bun $V all のように変数で渡されることが多いので、同じ文の中で決まる変数だけを値に戻す。
function expandVariables(command: string): string {
  const values = new Map<string, string>();
  const fill = (text: string) => text.replace(/\$(?:\{(\w+)\}|(\w+))/g, (whole, braced?: string, bare?: string) => values.get(braced ?? bare ?? "") ?? whole);
  for (const [, name, value] of [...command.matchAll(ASSIGNMENT), ...command.matchAll(LOOP)]) values.set(name!, fill(value!.replace(/^(["'])(.*)\1$/s, "$2")));
  return fill(command);
}

// PR の本文や文書に書いた語は実行されない。シェルに渡すか、.sh のファイルに書く分だけを読む。
const withoutDocuments = (command: string) =>
  command.replace(/^(.*<<-?\s*(["']?)(\w+)\2.*)\n[\s\S]*?\n\s*\3(?=\s|$)/gm, (whole, opening: string) => (/\b(ba|z)?sh\b/.test(opening) ? whole : opening));

const VERIFY_SKILL = /(^|\/)\.claude\/skills\/verify-[^/]+(\/|$)/;
const NOT_RUNNERS = new Set(["git", "gh", "pgrep", "pkill", "agent-browser"]);

function runsWholeVerification(command: string): boolean {
  let inSkill = false;
  for (const words of looseCommands(expandVariables(withoutDocuments(command)))) {
    const name = programOf(words[0] ?? "");
    if (name === "cd") inSkill = VERIFY_SKILL.test(words[1] ?? "");
    if (TEXT_COMMANDS.has(name) || NOT_RUNNERS.has(name)) continue;
    const script = inSkill ? 0 : words.findIndex((word) => VERIFY_SKILL.test(word));
    if (script >= 0 && words.slice(script + 1).some((word) => word === "all" || word === "--all")) return true;
  }
  return false;
}

export function devViolation(command: string, role: Role): string | undefined {
  if (role === "implement" && runsWholeVerification(command)) {
    return "実装する bot は、検証用スクリプトをすべて実行する指定（all）を使えません。SKILL.md にある機能の一覧から、変更に関係する機能の名前だけを渡して実行してください。すべてを実行してよいのは、検証する bot が PR ごとに1回までです（形を直す: 変更に関係する機能の名前だけを渡す）";
  }
  for (const [path = "", ...args] of looseCommands(withoutMergedOutput(command))) {
    const name = programOf(path);
    if (name === "git") {
      const reason = gitViolation(args, role);
      if (reason) return reason;
    } else if (name === "gh") {
      if (GH_WRITES[role].has(`${args[0]} ${args[1]}`)) continue;
      // 中身と宛先は authority.ts の hook が見る。
      if (role === "implement" && args[0] === "api" && reviewReply(args.slice(1))) continue;
      const reason = checkGh(args);
      if (reason) return reason;
    } else if (!TEXT_COMMANDS.has(name) && args.some((arg) => /^(deploy|publish)(:|$)/.test(arg))) {
      return `${name} でのデプロイや公開をしないでください`;
    }
  }
  return undefined;
}

// 名前が呼び出しごとに違わないと、同じ PR を検証するほかの1体と同じ場所を使う。
function verifyWorktreeViolation(command: string, id: string | undefined): string | undefined {
  for (const [name = "", ...args] of looseCommands(command)) {
    const at = args.indexOf("worktree");
    if (basename(name) !== "git" || at < 0 || args[at + 1] !== "add") continue;
    const path = args.slice(at + 2).find((arg) => !arg.startsWith("-")) ?? "";
    if (id === undefined || verifyWorktreeOf(basename(path)) !== id || !dirname(path).endsWith(".wt")) {
      return `検証用の worktree は <repo>.wt/${verifyWorktreeName("<番号>", id ?? "<呼び出しのID>")} に --detach で作成してください（形を直す）`;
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
    let reason: string | undefined;
    if (input.tool_name === "Bash") {
      const command = commandOf(input.tool_input);
      // 新しい repo を作る条件は authority.ts の hook が見る。
      if (role !== "implement" || !singleGh(command, "repo", "create")) reason = devViolation(command, role);
      if (role === "verify") reason ??= verifyWorktreeViolation(command, input.agent_id ?? self);
    } else if (role === "verify") reason = "検証する bot はファイルを書き換えられません";
    else {
      const target = writeTarget(input.tool_input);
      if (!writableByWorker(target, input.cwd, space, projectsDir)) reason = `${target} は worktree（${projectsDir}/<repo>.wt/<名前>/）の外です`;
    }
    return reason ? denyFixable(reason) : {};
  };
}
