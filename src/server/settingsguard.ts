import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { looseCommands, programOf, withoutTextHeredocs } from "./commands.ts";
import type { Config } from "./config.ts";
import { denyFinal, writeTarget } from "./hooks.ts";
import { isKept, mentionsPath } from "./paths.ts";
import { guardDir } from "./execguard/install.ts";
import { confineScript, modelChoiceFile, providersDir } from "./guard.ts";

// 動いている CoS の権限の設定を、bot が書き換えないようにする。柵の無い bot にも掛ける。
// 「使っている」のは、設定ファイルの権限の項目、利用者と作業場所の settings の hook と permissions、その hook が指すファイル、
// 本体の checkout の定義（.claude/）とサーバーのコード。worktree（<本体>.wt/）はここに入らない。

// 設定ファイルと settings のうち、権限を決める項目。ほかの項目（service など）は bot が直してよい。
export const CONFIG_KEYS = ["bots", "bashGuard", "github", "tracker"];
const SETTINGS_KEYS = ["hooks", "permissions", "disableAllHooks"];
const CODE = [".claude", "src", "scripts", "dist"];

type Kept = {
  // 丸ごと書き換えない場所。
  sealed: string[];
  // 権限の項目だけを守る JSON。
  keyed: { file: string; keys: string[] }[];
  // 作業ツリーを書き換える git を打たせない checkout。
  checkouts: string[];
};

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

const stat = (path: string) => statSync(path, { throwIfNoEntry: false });
const expand = (path: string) => path.replace(/^(~|\$HOME|\$\{HOME\})(?=$|\/)/, homedir());

// hook のコマンドに書かれた、実在するファイル。
function hookFiles(settings: unknown, base: string): string[] {
  const found: string[] = [];
  const visit = (value: unknown, key?: string) => {
    if (typeof value === "string") {
      if (key !== "command") return;
      for (const word of looseCommands(value).flat()) {
        const path = resolve(base, expand(word.replace(/^\$\{?CLAUDE_PROJECT_DIR\}?/, base)));
        // フォルダは、hook の引数（作業の場所など）のことがあるので数えない。
        if (word.includes("/") && stat(path)?.isFile() && !/^\/(usr|bin|sbin|opt|System|Library)\//.test(path)) found.push(path);
      }
    } else if (value && typeof value === "object") for (const [name, child] of Object.entries(value)) visit(child, name);
  };
  visit((settings as { hooks?: unknown } | undefined)?.hooks);
  return found;
}

export function keptPlaces(config: Config, userDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude")): Kept {
  const projects = [userDir, join(config.space, ".claude")];
  const settings = projects.flatMap((dir) => ["settings.json", "settings.local.json"].map((name) => join(dir, name)));
  const checkouts = [...new Set([config.agentsRoot, config.repoRoot])];
  return {
    sealed: [
      ...checkouts.flatMap((root) => CODE.map((name) => join(root, name))),
      join(config.space, ".claude", "agents"),
      confineScript(config.home),
      modelChoiceFile(config.home),
      providersDir(config.home),
      guardDir(config.home),
      ...(config.bashGuard ? [config.bashGuard] : []),
      ...settings.flatMap((file) => hookFiles(readJson(file), config.space)),
    ],
    keyed: [{ file: config.settingsFile, keys: CONFIG_KEYS }, ...settings.map((file) => ({ file, keys: SETTINGS_KEYS }))],
    checkouts,
  };
}

const sorted = (value: unknown): unknown =>
  Array.isArray(value) ? value.map(sorted) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, sorted(child)])) : value;
const pick = (json: unknown, keys: string[]) => JSON.stringify(keys.map((key) => sorted((json as Record<string, unknown> | undefined)?.[key]) ?? null));

// Write と Edit の後の中身。分からないときは undefined。
function after(tool: string, input: Record<string, unknown>, file: string): string | undefined {
  if (tool === "Write") return typeof input.content === "string" ? input.content : undefined;
  const { old_string: before, new_string: next, replace_all: all } = input;
  if (tool !== "Edit" || typeof before !== "string" || typeof next !== "string" || before === "" || !existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8");
  return all ? text.split(before).join(next) : text.replace(before, () => next);
}

export function fileViolation(tool: string, input: Record<string, unknown>, cwd: string, kept: Kept): string | undefined {
  const target = writeTarget(input);
  if (target === "") return undefined;
  const path = resolve(cwd, expand(target));
  for (const { file, keys } of kept.keyed) {
    if (!isKept(file, path, cwd)) continue;
    const text = after(tool, input, file);
    let next: unknown;
    try {
      next = JSON.parse(text ?? "");
    } catch {
      return `${file} には権限の設定があります。変更後の中身を JSON として確認できません`;
    }
    const now = existsSync(file) ? readJson(file) : {};
    return pick(now, keys) === pick(next, keys) ? undefined : `${file} の ${keys.join("、")} は権限の設定です。bot は変更できません（ほかの項目は直せます）`;
  }
  const sealed = kept.sealed.find((dir) => isKept(dir, path, cwd) && !isKept(join(dir, "worktrees"), path, cwd));
  return sealed ? `${sealed} は、実行中の CoS が使っている定義、hook、コードです。直すときは worktree で行い、PR にしてください` : undefined;
}

const RUNNERS = /^(bun|bunx|node|deno|python3?|ruby|perl|osascript|bash|sh|zsh)$/;
const INLINE = /^(-c|-e|-p|--eval|--print|-)$|<</;
// 引数のファイルを書き換える、消す、置き換えるコマンド。
const ALL_ARGS = new Set(["rm", "rmdir", "unlink", "mv", "tee", "truncate", "touch", "mkdir", "chmod", "chown", "ln", "sponge", "ed", "ex", "vim", "vi", "nano", "shred", "trash"]);
const LAST_ARG = new Set(["cp", "rsync", "install", "ditto"]);
const GIT_CHANGES = new Set(["checkout", "switch", "reset", "restore", "merge", "rebase", "pull", "apply", "am", "stash", "clean", "revert", "cherry-pick", "rm", "mv"]);

// 区切りごとの、書き換える先の語と起点。
function writes(words: string[], here: string): { targets: string[]; removed: string[] } {
  const [path = "", ...args] = words;
  const name = programOf(path);
  const targets: string[] = [];
  for (let i = 0; i < words.length; i++) {
    // 空白の無い語は、'{}'>file のように前の語とつながった形も見る。-> と => は数えない。
    const redirect = /\s/.test(words[i]!) ? null : /(?<![-=>])>>?\|?([^>]*)$/.exec(words[i]!);
    if (redirect) targets.push(redirect[1] || (words[i + 1] ?? ""));
  }
  const plain = args.filter((arg) => !arg.startsWith("-") && !/^(\d|&)?[<>]/.test(arg));
  const valueOf = (...flags: string[]) => args.flatMap((arg, i) => (flags.includes(arg) ? [args[i + 1] ?? ""] : flags.some((flag) => flag.startsWith("--") && arg.startsWith(`${flag}=`)) ? [arg.slice(arg.indexOf("=") + 1)] : []));
  if (ALL_ARGS.has(name)) targets.push(...plain);
  else if (LAST_ARG.has(name)) targets.push(...plain.slice(-1), ...valueOf("-t", "--target-directory"));
  else if ((name === "sed" || name === "perl") && args.some((arg) => /^(-[a-zA-Z]*i|--in-place)/.test(arg))) targets.push(...plain);
  else if (name === "dd") targets.push(...args.filter((arg) => arg.startsWith("of=")).map((arg) => arg.slice(3)));
  else if (name === "curl") targets.push(...valueOf("-o", "--output"));
  else if (name === "wget") targets.push(...valueOf("-O", "--output-document"));
  else if (name === "tar") targets.push(...valueOf("-C", "--directory"));
  else if (name === "unzip") targets.push(...valueOf("-d"));
  else if (name === "patch") targets.push(...plain, ...valueOf("-d", "--directory"), ".");
  else if (name === "find" && args.some((arg) => /^-(delete|exec|execdir)$/.test(arg))) targets.push(...plain.slice(0, 1));
  // フォルダへ写す、移すときは、中にできるファイルも見る。
  const into = plain.at(-1) ?? "";
  if ((name === "mv" || LAST_ARG.has(name)) && plain.length > 1 && stat(resolve(here, expand(into)))?.isDirectory()) targets.push(...plain.slice(0, -1).map((source) => join(into, basename(source))));
  // 消すか、ほかへ移す物。名前で絞った find は、フォルダごとは消さない。
  const filtered = args.some((arg) => /^-(i?name|i?path|regex)$/.test(arg));
  const removed = name === "rm" || name === "trash" ? plain : name === "mv" ? plain.slice(0, -1) : name === "find" && !filtered ? targets : [];
  return { targets: targets.filter((target) => target !== "" && target !== "/dev/null"), removed };
}

export function commandViolation(command: string, cwd: string, kept: Kept): string | undefined {
  const text = withoutTextHeredocs(command);
  const segments = looseCommands(text);
  const files = [...kept.sealed, ...kept.keyed.map(({ file }) => file)];
  const config = kept.keyed[0]!.file;
  const why = (place: string) =>
    kept.keyed.some(({ file }) => file === place)
      ? `${place} には権限の設定があります。Bash では書き換えないでください。権限以外の項目は Edit で直してください`
      : `${place} は、実行中の CoS が使っている定義、hook、コード、または権限の設定です。直すときは worktree で行い、PR にしてください`;
  // スクリプトの中身は読めないので、その場で書いたコードに守る場所の名前があれば止める。
  if (segments.some(([path = "", ...args]) => RUNNERS.test(programOf(path)) && args.some((arg) => INLINE.test(arg)))) {
    const named = files.find((file) => mentionsPath(text, file));
    if (named) return why(named);
  }
  let here = resolve(cwd);
  for (const words of segments) {
    const [path = "", ...args] = words;
    const name = programOf(path);
    if (name === "cd" || name === "pushd") {
      here = resolve(here, expand(args.find((arg) => !arg.startsWith("-")) ?? "~"));
      continue;
    }
    if (name === "git" || (name === "gh" && args[0] === "pr" && args[1] === "checkout")) {
      let dir = here;
      let at = 0;
      while (name === "git" && args[at]?.startsWith("-")) {
        if (args[at] === "-C") dir = resolve(dir, expand(args[at + 1] ?? ""));
        at += args[at] === "-C" || args[at] === "-c" ? 2 : 1;
      }
      const sub = name === "gh" ? "checkout" : (args[at] ?? "");
      const listing = sub === "stash" && /^(list|show)$/.test(args[at + 1] ?? "");
      const root = GIT_CHANGES.has(sub) && !listing ? kept.checkouts.find((checkout) => isKept(checkout, dir, "/") && !isKept(join(checkout, ".claude", "worktrees"), dir, "/")) : undefined;
      if (root) return `${root} は、実行中の CoS の本体の checkout です。作業ツリーを書き換える git コマンドは実行しないでください。直すときは worktree で行ってください`;
    }
    const { targets, removed } = writes(words, here);
    for (const target of targets) {
      // ワイルドカードは、その手前のフォルダで見る。最後が * だけなら、フォルダごと消すのと同じ。
      const parts = expand(target).split("/");
      const wild = parts.findIndex((part) => /[*?[{]/.test(part));
      const whole = wild === -1 || (wild === parts.length - 1 && parts[wild] === "*");
      const fixed = wild === -1 ? expand(target) : parts.slice(0, wild).join("/") || (isAbsolute(expand(target)) ? "/" : ".");
      const full = resolve(here, fixed);
      const inside = files.find((file) => isKept(file, full, "/") && !isKept(join(file, "worktrees"), full, "/"));
      if (inside) return why(inside);
      // 上のフォルダごと消す、動かす形。
      const above = removed.includes(target) && whole ? files.find((file) => existsSync(file) && isKept(full, file, "/")) : undefined;
      if (above) return why(above);
      if (wild !== -1 && basename(expand(target)).includes(basename(config)) && isKept(dirname(config), full, "/")) return why(config);
    }
  }
  return undefined;
}

export function guardSettings(config: Config): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const tool = input.tool_input as Record<string, unknown>;
    const kept = keptPlaces(config);
    const reason = input.tool_name === "Bash" ? commandViolation(String(tool.command ?? ""), input.cwd, kept) : /^(Write|Edit|NotebookEdit)$/.test(input.tool_name) ? fileViolation(input.tool_name, tool, input.cwd, kept) : undefined;
    return reason ? denyFinal(reason) : {};
  };
}
