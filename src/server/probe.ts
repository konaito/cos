import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, sep } from "node:path";

// git と gh に、仕事の後が片付いたかを聞く。読むだけで、書き換えない。

export type PrCheck = { state: "OPEN" | "MERGED" | "CLOSED"; head: string } | { state: "unknown"; why: string };
export type WorktreeCheck =
  | { state: "resolved" }
  // PR に全部入っていて、残りは PR の側で追う。
  | { state: "in_pr"; url: string }
  | { state: "unshipped"; why: string; mark: string }
  | { state: "unknown"; why: string };

export type Command = (cmd: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

const TIMEOUT_MS = 20_000;

export const runCommand: Command = async (cmd) => {
  const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: TIMEOUT_MS, env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" } });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
};

const why = (text: string) => text.split("\n")[0]!.slice(0, 160);

async function ask(command: Command, cmd: string[]): Promise<string> {
  const { code, stdout, stderr } = await command(cmd);
  if (code !== 0) throw new Error(`${cmd[0]} が失敗した: ${why(stderr || stdout || `終了コード ${code}`)}`);
  return stdout;
}

type Pull = { url: string; state: "OPEN" | "MERGED" | "CLOSED"; headRefOid: string };
const STATES = new Set(["OPEN", "MERGED", "CLOSED"]);

function pullOf(value: unknown): Pull {
  const pull = value as Partial<Pull> | null;
  if (!pull || !STATES.has(pull.state ?? "") || typeof pull.headRefOid !== "string") throw new Error("gh の返事の形が読めない");
  return pull as Pull;
}

export async function checkPr(command: Command, url: string): Promise<PrCheck> {
  try {
    const pull = pullOf(JSON.parse(await ask(command, ["gh", "pr", "view", url, "--json", "state,headRefOid"])));
    return { state: pull.state, head: pull.headRefOid };
  } catch (error) {
    return { state: "unknown", why: why(String(error)) };
  }
}

const inside = (root: string, path: string) => path.startsWith(root.endsWith(sep) ? root : root + sep);
const real = (path: string) => (existsSync(path) ? realpathSync(path) : path);

// git は置き場の設定でコマンドを動かせるので、bot の仕事の置き場（roots）の外では動かさない。
export async function checkWorktree(command: Command, written: string, roots: string[]): Promise<WorktreeCheck> {
  const path = written.replace(/^(~|\$HOME|\$\{HOME\})(?=\/)/, homedir());
  if (!isAbsolute(path) || path.includes("$")) return { state: "unknown", why: "場所が絶対パスでないので確かめられない" };
  // 置き場ごと見えないときは、消したのか読めないのかが分からない。
  if (!existsSync(path)) return existsSync(dirname(path)) ? { state: "resolved" } : { state: "unknown", why: "置き場が見つからない" };
  const resolved = real(path);
  if (!roots.some((root) => inside(real(root), resolved))) return { state: "unknown", why: "bot の仕事の置き場の外なので確かめない" };
  const git = (...args: string[]) => ask(command, ["git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "--no-optional-locks", "-C", resolved, ...args]);
  try {
    const [head, branch, dirty] = [await git("rev-parse", "HEAD"), await git("rev-parse", "--abbrev-ref", "HEAD"), await git("status", "--porcelain")];
    const changed = dirty === "" ? 0 : dirty.split("\n").length;
    const uncommitted = changed > 0 ? `コミットしていない変更が${changed}件` : "";
    const unshipped = (reason: string): WorktreeCheck => ({ state: "unshipped", why: [reason, uncommitted].filter(Boolean).join("、"), mark: `${head}:${Bun.hash(dirty).toString(36)}` });
    if (branch === "HEAD") return changed > 0 ? unshipped("ブランチの無い状態") : { state: "resolved" };
    const base = await git("symbolic-ref", "--short", "refs/remotes/origin/HEAD").catch(() => "origin/main");
    const ahead = Number(await git("rev-list", "--count", `${base}..HEAD`));
    if (!Number.isInteger(ahead)) throw new Error("コミットの数が読めない");
    if (ahead === 0) return changed > 0 ? unshipped(`${branch} に`) : { state: "resolved" };
    const remote = await git("remote", "get-url", "origin");
    const repo = /github\.com[:/]([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(remote)?.[1];
    if (!repo) return unshipped(`${branch} に PR の無いコミットが${ahead}件`);
    const listed: unknown = JSON.parse(await ask(command, ["gh", "pr", "list", "-R", repo, "--head", branch, "--state", "all", "--json", "url,state,headRefOid"]));
    if (!Array.isArray(listed)) throw new Error("gh の返事の形が読めない");
    const pulls = listed.map(pullOf);
    const open = pulls.find((pull) => pull.state === "OPEN");
    const merged = pulls.find((pull) => pull.state === "MERGED" && pull.headRefOid === head);
    if (changed === 0 && merged) return { state: "resolved" };
    if (changed === 0 && open?.headRefOid === head) return { state: "in_pr", url: open.url };
    if (open) return unshipped(open.headRefOid === head ? `${branch} の PR に入っていない` : `${branch} に push していないコミットがある`);
    return unshipped(`${branch} に PR の無いコミットが${ahead}件`);
  } catch (error) {
    return { state: "unknown", why: why(String(error)) };
  }
}
