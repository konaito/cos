import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { Policy } from "./access.ts";
import type { Github } from "./config.ts";
import { looseCommands } from "./devguard.ts";
import { parseSimpleCommands, segmentViolation } from "./readonly.ts";
import { projectsDir } from "./transcript.ts";
import { runningDir } from "./workplace.ts";

const REPO_CREATE_ENDPOINT = /(^|[\s"'/])(user\/repos|orgs\/[^\s/"']+\/repos)(?=$|[\s"'?])/;
const PUBLIC_FIELD = /visibility["']?\s*[=:]\s*["']?(public|internal)|private["']?\s*[=:]\s*["']?false/i;

function statements(command: string): string[] {
  return command
    .split(/&&|\|\||\n/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function publicRepoViolation(command: string): string | undefined {
  for (const part of statements(command)) {
    if (/\bgh\s+repo\s+create\b/.test(part)) {
      if (/--(public|internal)\b/.test(part)) return "gh repo create に --public か --internal が付いている";
      if (!/--private\b/.test(part)) return "gh repo create に --private が無い";
    }
    if (/\bgh\s+repo\s+edit\b/.test(part)) {
      const visibility = /--visibility[=\s]+["']?(\w+)/.exec(part);
      if (visibility && visibility[1] !== "private") return `gh repo edit が公開範囲を ${visibility[1]} に変えようとしている`;
    }
    if (/\bgh\s+gist\s+create\b/.test(part) && /(--public\b|\s-p\b)/.test(part)) {
      return "gh gist create に --public が付いている";
    }
    const callsApi = /\bgh\s+api\b/.test(part) || /api\.github\.com/.test(part);
    if (callsApi) {
      if (PUBLIC_FIELD.test(part)) return "GitHub の API で公開範囲を public にしようとしている";
      if (REPO_CREATE_ENDPOINT.test(part) && !/private["']?\s*[=:]\s*["']?true/i.test(part)) {
        const reads = /\bgh\s+api\b/.test(part) && !/(-X|--method)\s+(POST|PUT|PATCH)\b/i.test(part) && !/\s(-f|-F|--field|--raw-field|--input)\b/.test(part);
        if (!reads) return "GitHub の API でリポジトリを作ろうとしているが private=true が無い";
      }
    }
  }
  return undefined;
}

const GITHUB_REPO = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?=$|[\s"'/])/g;

export function pushesIn(command: string): string[] {
  return statements(command).filter((part) => /\bgit\b[^|;]*\bpush\b/.test(part) || /\bgh\s+repo\s+sync\b/.test(part));
}

function candidateDirs(command: string, cwd: string): string[] {
  const dirs = new Set<string>([cwd]);
  for (const match of command.matchAll(/(?:\bcd|\s-C)\s+("([^"]+)"|'([^']+)'|(\S+))/g)) {
    const path = match[2] ?? match[3] ?? match[4]!;
    const expanded = path.replace(/^~(?=$|\/)/, process.env.HOME ?? "~");
    dirs.add(isAbsolute(expanded) ? expanded : resolve(cwd, expanded));
  }
  return [...dirs].filter((dir) => existsSync(dir));
}

export type Visibility = "PUBLIC" | "PRIVATE" | "INTERNAL" | "MISSING";
export type VisibilityLookup = (repo: string) => Promise<Visibility>;
export type RemoteLookup = (dir: string) => Promise<string>;

async function run(cmd: string[]): Promise<{ out: string; err: string; code: number }> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { out, err, code };
}

export const ghVisibility: VisibilityLookup = async (repo) => {
  const { out, err, code } = await run(["gh", "repo", "view", repo, "--json", "visibility", "--jq", ".visibility"]);
  if (code === 0) return out.trim() as Visibility;
  if (/Could not resolve to a Repository/i.test(err)) return "MISSING";
  throw new Error(`gh repo view ${repo} が失敗した: ${err.trim().slice(0, 200)}`);
};

export const gitRemotes: RemoteLookup = async (dir) => {
  const { out, code } = await run(["git", "-C", dir, "remote", "-v"]);
  return code === 0 ? out : "";
};

export async function publicPushViolation(
  command: string,
  cwd: string,
  visibility: VisibilityLookup = ghVisibility,
  remotes: RemoteLookup = gitRemotes,
  ownRepos: string[] = [],
): Promise<string | undefined> {
  const pushes = pushesIn(command);
  if (pushes.length === 0) return undefined;

  const sources = [...pushes];
  for (const dir of candidateDirs(command, cwd)) sources.push(await remotes(dir));

  const repos = new Set<string>();
  for (const source of sources) {
    for (const match of source.matchAll(GITHUB_REPO)) repos.add(`${match[1]}/${match[2]}`);
  }
  for (const repo of repos) {
    if (ownRepos.includes(repo.toLowerCase())) return `push 先の ${repo} は bot の定義とサーバーのコードがあるリポジトリ`;
    let found: Visibility;
    try {
      found = await visibility(repo);
    } catch (error) {
      return `push 先の ${repo} の公開範囲を確かめられなかった（${String(error)}）`;
    }
    if (found === "PUBLIC" || found === "INTERNAL") return `push 先の ${repo} が ${found} のリポジトリ`;
  }
  return undefined;
}

// push を通さずに、API でファイルやブランチを書き換える形。
function apiWrites(command: string, ownRepos: string[]): string | undefined {
  const calls = looseCommands(command).filter(([name = "", ...args]) => (/(^|\/)gh$/.test(name) && args.includes("api")) || /(^|\/)curl$/.test(name));
  for (const call of calls) {
    const text = call.join(" ").toLowerCase();
    const repo = ownRepos.find((own) => text.includes(`repos/${own}/`));
    if (repo && /\s(-x|--method|-f|-F|--field|--raw-field|--input|-d|--data\S*|-t)(\s|=)/i.test(text) && !/(-x|--method)[ =]?get\b/.test(text)) return `${repo} は bot の定義とサーバーのコードがあるリポジトリ。API で書き換えない`;
  }
  return undefined;
}

export function denyPublicRepo(policy: Policy, { ownRepos }: Github): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash") return {};
    const command = String((input.tool_input as { command?: unknown }).command ?? "");
    // 実装する bot の push は、宛先と中身を authority.ts の hook が見る。
    const reason = publicRepoViolation(command) ?? apiWrites(command, ownRepos) ?? (policy.is(input.agent_type, "implement") ? undefined : await publicPushViolation(command, input.cwd, ghVisibility, gitRemotes, ownRepos));
    if (!reason) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `CoS の決まりで止めた: ${reason}。bot が作ってよいのは private のリポジトリだけで、public のリポジトリへ push してよいのは実装の bot だけ。別の書き方で回避せず、できなかったこととして報告する`,
      },
    };
  };
}

function realOrSelf(path: string): string {
  let current = path;
  const tail: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return path;
    tail.unshift(current.slice(parent.length + 1));
    current = parent;
  }
  return join(realpathSync(current), ...tail);
}

export function isInside(root: string, target: string, cwd: string): boolean {
  const resolvedRoot = realOrSelf(resolve(root));
  const resolvedTarget = realOrSelf(isAbsolute(target) ? target : resolve(cwd, target));
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + sep);
}

const PATH_END = /[\s"'`/;|&()<>]/;

export function mentionsPath(command: string, root: string, home = process.env.HOME ?? ""): boolean {
  const forms = new Set([resolve(root), realOrSelf(resolve(root))]);
  for (const form of [...forms]) {
    if (home === "" || !form.startsWith(home + sep)) continue;
    const rest = form.slice(home.length);
    for (const prefix of ["~", "$HOME", "${HOME}"]) forms.add(prefix + rest);
  }
  for (const form of forms) {
    for (let at = command.indexOf(form); at !== -1; at = command.indexOf(form, at + 1)) {
      const next = command[at + form.length];
      if (next === undefined || PATH_END.test(next)) return true;
    }
  }
  return false;
}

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

export type Places = { agentsRoot: string; home: string; space: string; settingsFile: string };

// 会話の記録の正本。同じ置き場の tool-results は、Claude Code が長い出力を bot に読ませるために使う。
function isTranscript(path: string): boolean {
  const root = realOrSelf(resolve(projectsDir()));
  const target = realOrSelf(resolve(path));
  return isInside(root, target, "/") && target.slice(root.length).split(sep)[3] !== "tool-results";
}

// 設定ファイル、会話の記録、Claude Code が作業場所から読む指示。書けると、bot が自分の権限や指示を変えられる。
// 画面で選んだ CoS のモデルの控え。書くのはサーバーだけ。
export const modelChoiceFile = (home: string) => join(home, "model-choice.json");

export function isProtected(path: string, { agentsRoot, home, space, settingsFile }: Places): boolean {
  const inside = (root: string) => isInside(root, path, "/");
  if (inside(agentsRoot) || inside(settingsFile) || inside(modelChoiceFile(home)) || inside(join(home, "conversations")) || isTranscript(path) || inside(runningDir(home)) || inside(join(home, ".claude"))) return true;
  if (["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".mcp.json"].some((name) => inside(join(space, name)) || inside(join(home, name)))) return true;
  return inside(join(space, ".claude")) && !["agent-memory", "agent-memory-local"].some((name) => inside(join(space, ".claude", name)));
}

// 相対パスと cd でたどった先も見る。変数やスクリプトの中のパスまでは見ない。
export function findPath(command: string, cwd: string, wanted: (path: string) => boolean): string | undefined {
  const home = process.env.HOME ?? "";
  const dirs = new Set(candidateDirs(command, cwd));
  const words = looseCommands(command).flat().flatMap((word) => [word, ...word.split(/[=<>,:]+/)]);
  for (const word of new Set(words)) {
    const path = word.replace(/^(~|\$HOME|\$\{HOME\})(?=$|\/)/, home);
    if (path === "" || path.startsWith("-") || /[\s$`]/.test(path)) continue;
    for (const dir of isAbsolute(path) ? ["/"] : dirs) if (wanted(resolve(dir, path))) return resolve(dir, path);
  }
  return undefined;
}

export function protectedPathIn(command: string, cwd: string, places: Places): string | undefined {
  return findPath(command, cwd, (path) => isProtected(path, places));
}

export function denyAgentsDirWrites(policy: Policy, places: Places): HookCallback {
  const { agentsRoot } = places;
  const deny = (reason: string) => ({
    hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: reason },
  });
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    if (input.tool_name === "Bash") {
      const command = String((input.tool_input as { command?: unknown }).command ?? "");
      const { access } = policy.of(input.agent_type);
      // 読むだけの bot の Bash は denyReadOnlyWrites が書き込みを止めるので、この repo の進み具合も読める。
      if (access === "read" || access === "manage") return {};
      const hit = protectedPathIn(command, input.cwd, places);
      if (hit !== undefined && !isInside(agentsRoot, hit, "/")) return deny(`CoS の決まりで止めた: ${hit} は CoS の設定、記録、指示の置き場。bot は Bash でここを指さない`);
      if (hit === undefined && !mentionsPath(command, agentsRoot)) return {};
      if (access === "implement" || access === "verify") {
        if (onlyPreparesWorktree(command, agentsRoot)) return {};
        return deny(`CoS の決まりで止めた: ${agentsRoot} は bot の定義とサーバーのコードがある本体の checkout。Bash でここを指してよいのは、読むコマンドと、git -C ${agentsRoot} fetch origin、git -C ${agentsRoot} worktree add -b <ブランチ> ${agentsRoot}.wt/<名前> origin/main（検証は --detach <パス> <SHA>）だけ。cd で入らず、変数を使わず、ほかの操作とつながずに打つ（形を直す）。書き換えは worktree の中でする`);
      }
      return deny(`CoS の決まりで止めた: ${agentsRoot} は bot の定義とサーバーのコードがある場所。bot はここを書き換えない。Bash ではこの場所を指さず、読むなら Read を使う`);
    }
    const toolInput = input.tool_input as { file_path?: unknown; notebook_path?: unknown };
    const target = String(toolInput.file_path ?? toolInput.notebook_path ?? "");
    if (!/^(Write|Edit|NotebookEdit)$/.test(input.tool_name) || target === "" || !isProtected(isAbsolute(target) ? target : resolve(input.cwd, target), places)) return {};
    return deny(`CoS の決まりで止めた: ${target} は bot の定義、サーバーのコード、CoS の設定がある場所。bot はここを書き換えない`);
  };
}
