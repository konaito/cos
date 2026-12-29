import { lstatSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { realOrSelf } from "./paths.ts";

export function workRoot(space: string): string {
  return join(space, "work");
}

export function workDir(space: string, agentType: string, agentId: string): string {
  return join(workRoot(space), agentType, agentId);
}

const ONE_FOLDER = /^(?!\.{1,2}$)[^/\\]+$/;

export function ownWorkDir(space: string, agentType: string, agentId: string): string | undefined {
  return ONE_FOLDER.test(agentType) && ONE_FOLDER.test(agentId) ? workDir(space, agentType, agentId) : undefined;
}

// 置き場に cd すると、git は HEAD や .git を、bun は bunfig.toml を読んで、書いた中身のコマンドを動かす。
// 名前を挙げて断ると漏れるので、書けるのは . で始まらない文書だけにする。下の名前は、文書の拡張子でも指示や設定として読まれる。
const DOCUMENT = /\.(md|txt|json|jsonl|csv|tsv|log|html|svg|xml|yaml|yml|diff|patch)$/i;
const READ_AS_SETTINGS = /^(claude\.md|claude\.local\.md|agents\.md|agent-browser\.json)$/i;

function savable(names: string[]): boolean {
  const folded = names.map((name) => name.normalize("NFKC"));
  return DOCUMENT.test(folded.at(-1) ?? "") && !folded.some((name) => name.startsWith(".") || READ_AS_SETTINGS.test(name));
}

// まだ無い場所を指すリンクは realpath で解けないので、置き場より下は1段ずつ見て、リンクがあれば通さない。
function linked(root: string, names: string[]): boolean {
  let current = root;
  for (const name of names) {
    current = join(current, name);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
  }
  return false;
}

export function inOwnWork(space: string, agentType: string, agentId: string, target: string): boolean {
  const dir = ownWorkDir(space, agentType, agentId);
  // リンクの後の .. は、字面でたたむと行き先が変わるので、.. は通さない。
  if (dir === undefined || !isAbsolute(target) || target.split(sep).includes("..")) return false;
  const root = realOrSelf(resolve(workRoot(space)));
  const path = resolve(target);
  const prefix = [dir, join(root, agentType, agentId)].map((own) => resolve(own) + sep).find((own) => path.startsWith(own));
  if (prefix === undefined) return false;
  const rest = path.slice(prefix.length).split(sep);
  return savable(rest) && !linked(root, [agentType, agentId, ...rest]);
}

// 検証の worktree を作った bot の控え。サーバーが落ちた後に、残った worktree を見分ける。
export function runningDir(home: string): string {
  return join(home, "running");
}

export function verifyWorktreeName(number: string, id: string): string {
  return `verify-${number}-${id}`;
}

export function verifyWorktreeOf(name: string): string | undefined {
  return /^verify-\d+-([\w-]+)$/.exec(name)?.[1];
}
