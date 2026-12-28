import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";

// git と gh に、仕事の後が片付いたかを聞く。読むだけで、書き換えない。

export type PrCheck = { state: "OPEN" | "MERGED" | "CLOSED"; head: string } | { state: "unknown"; why: string };
export type WorktreeCheck =
  | { state: "resolved" }
  // PR に全部入っていて、残りは PR の側で追う。
  | { state: "in_pr"; url: string; more?: string[] }
  | { state: "unshipped"; why: string; mark: string }
  | { state: "unknown"; why: string; mark?: string };

// worktree で見たブランチとコミット。worktree を消しても、ブランチを替えても、残ったコミットを追えるように控える。
// tips の鍵は、ブランチの名前か、"HEAD"（いまブランチの無い状態）か、置いて離れたコミットの ID。値は最後に見た先頭で、まだ見ていなければ空。
export type Tracked = { repo?: string; tips: Record<string, string> };

export type Command = (cmd: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

const TIMEOUT_MS = 20_000;

export const runCommand: Command = async (cmd) => {
  // GIT_NO_LAZY_FETCH は、足りないオブジェクトを取りに行くコマンドを、置き場の設定で動かさないため。
  const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: TIMEOUT_MS, env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" } });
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
export const expandHome = (written: string) => written.replace(/^(~|\$HOME|\$\{HOME\})(?=\/)/, homedir());
const SHA = /^[0-9a-f]{40}$/;
const SAFE = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "log.showSignature=false"];

// 置き場の設定の filter は、git status がコマンドとして動かすので、読み出して全部を空にする。
async function withoutFilters(command: Command, dir: string): Promise<string[]> {
  const listed = await command(["git", ...SAFE, "-C", dir, "config", "--null", "--name-only", "--get-regexp", "^filter\\."]);
  // 1 は、当たる設定が無い。
  if (listed.code !== 0 && listed.code !== 1) throw new Error(`git の設定を読めない: ${why(listed.stderr)}`);
  const names = new Set(listed.stdout.split("\0").flatMap((key) => (key.startsWith("filter.") ? [key.slice("filter.".length, key.lastIndexOf("."))] : [])));
  return [...names].flatMap((name) => {
    if (name.includes("=")) throw new Error("無効にできない filter の設定があるので、git を動かさない");
    return ["clean=", "smudge=", "process=", "required=false"].flatMap((entry) => ["-c", `filter.${name}.${entry}`]);
  });
}

// コミットしていない変更の中身が変わったかは、ファイルの大きさと更新の時刻で見る。中身を git に読ませない。
function fingerprintOf(dir: string, status: string): { count: number; mark: string } {
  const entries = status.split("\0").filter((entry) => entry !== "");
  const seen = entries.map((entry) => {
    const file = join(dir, /^\s*\S{1,2} ([\s\S]*)$/.exec(entry)?.[1] ?? entry);
    try {
      const { size, mtimeMs } = lstatSync(file);
      return `${entry}:${size}:${mtimeMs}`;
    } catch {
      return entry;
    }
  });
  return { count: entries.length, mark: Bun.hash(seen.join("\n")).toString(36) };
}

// git は置き場の設定でコマンドを動かせるので、bot の仕事の置き場（roots）と、そこに worktree を置くリポジトリの外では動かさない。
export async function checkWorktree(command: Command, written: string, roots: string[], tracked: Tracked = { tips: {} }): Promise<WorktreeCheck> {
  const path = expandHome(written);
  if (!isAbsolute(path) || path.includes("$")) return { state: "unknown", why: "場所が絶対パスでないので確かめられない" };
  const exists = existsSync(path);
  // 消した worktree は、本体のリポジトリに残ったコミットを調べる。
  const dir = exists ? real(path) : (tracked.repo ?? /^(.+?)\.wt\//.exec(path)?.[1]);
  if (!exists && (!dir || !existsSync(join(dir, ".git")))) {
    // 置き場ごと見えないときは、消したのか読めないのかが分からない。
    return existsSync(dirname(path)) && !tracked.repo ? { state: "resolved" } : { state: "unknown", why: "置き場が見つからない" };
  }
  const resolved = real(dir!);
  const allowed = roots.some((root) => inside(real(root), resolved) || (!exists && real(root) === `${resolved}.wt`));
  if (!allowed) return { state: "unknown", why: "bot の仕事の置き場の外なので確かめない" };

  let mark = "";
  try {
    const flags = [...SAFE, ...(await withoutFilters(command, resolved))];
    const run = (...args: string[]) => command(["git", ...flags, "--no-optional-locks", "-C", resolved, ...args]);
    const git = (...args: string[]) => ask(command, ["git", ...flags, "--no-optional-locks", "-C", resolved, ...args]);
    const { tips } = tracked;
    let branch: string | undefined;
    let changed = 0;
    let dirty = "";

    if (exists) {
      const head = await git("rev-parse", "HEAD");
      branch = await git("rev-parse", "--abbrev-ref", "HEAD");
      // サブモジュールの中では git status を動かさない（中の設定までは無効にできないため）。
      const status = fingerprintOf(resolved, await git("status", "--porcelain", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=dirty"));
      changed = status.count;
      // 変更が無いときは空にして、置き場を消しただけで指紋が変わらないようにする。
      dirty = status.count > 0 ? status.mark : "";
      const common = await git("rev-parse", "--path-format=absolute", "--git-common-dir");
      if (basename(common) === ".git") tracked.repo = dirname(common);
      if (branch === "HEAD") tips.HEAD = head;
      else {
        delete tips.HEAD;
        tips[branch] = head;
      }
      // この worktree で離れたブランチとコミットは、HEAD の履歴に残る。
      const log = await run("reflog", "show", "--format=%gs", "HEAD");
      for (const line of log.stdout.split("\n")) {
        const moved = /^checkout: moving from (\S+) to (\S+)$/.exec(line);
        for (const name of moved?.slice(1) ?? []) tips[name] ??= SHA.test(name) ? name : "";
      }
    } else if (Object.keys(tips).length === 0) {
      tips[basename(path)] = "";
    }

    for (const key of Object.keys(tips)) {
      if (key === "HEAD" || SHA.test(key)) continue;
      const now = await run("rev-parse", "--verify", "-q", `refs/heads/${key}^{commit}`);
      if (now.code === 0) tips[key] = now.stdout;
      // 一度も見ていない名前は、ブランチではない。
      else if (!tips[key]) delete tips[key];
    }

    mark = `${[...new Set(Object.values(tips).filter(Boolean))].sort().join(",")}:${dirty}`;
    const uncommitted = changed > 0 ? `コミットしていない変更が${changed}件` : "";
    const bad: string[] = [];
    const open = new Set<string>();
    const base = (await run("symbolic-ref", "--short", "refs/remotes/origin/HEAD")).stdout || "origin/main";
    const asked = new Map<string, Pull[]>();
    let repo: string | undefined | null = null;
    const branches = Object.keys(tips).filter((key) => key !== "HEAD" && !SHA.test(key));
    const checked = new Set<string>();

    // ブランチを先に見て、同じコミットはブランチの名前で知らせる。
    for (const key of [...branches, ...Object.keys(tips).filter((key) => !branches.includes(key))]) {
      const sha = tips[key]!;
      // 空は、確かめている間に足された名前。次の回で調べる。
      if (!sha || checked.has(sha)) continue;
      checked.add(sha);
      const ahead = Number(await git("rev-list", "--count", `${base}..${sha}`));
      if (!Number.isInteger(ahead)) throw new Error("コミットの数が読めない");
      if (ahead === 0) continue;
      const name = branches.includes(key) ? key : "ブランチの無い状態";
      if (repo === null) repo = /github\.com[:/]([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec((await run("remote", "get-url", "origin")).stdout)?.[1];
      const pulls: Pull[] = [];
      if (repo) {
        const remotes = (await git("for-each-ref", "--format=%(refname:lstrip=3)", "--contains", sha, "refs/remotes/origin")).split("\n").filter((ref) => ref !== "" && ref !== "HEAD" && `origin/${ref}` !== base);
        for (const candidate of [...new Set([...branches, ...remotes])].slice(0, 10)) {
          let listed = asked.get(candidate);
          if (!listed) {
            const answer: unknown = JSON.parse(await ask(command, ["gh", "pr", "list", "-R", repo, "--head", candidate, "--state", "all", "--json", "url,state,headRefOid"]));
            if (!Array.isArray(answer)) throw new Error("gh の返事の形が読めない");
            asked.set(candidate, (listed = answer.map(pullOf)));
          }
          pulls.push(...listed);
        }
      }
      // PR の先頭がこのコミットか、その先にあれば、中身は PR に入っている。
      const holds = async (pull: Pull) => pull.headRefOid === sha || (await run("merge-base", "--is-ancestor", sha, pull.headRefOid)).code === 0;
      let covered = false;
      for (const pull of pulls) {
        if (pull.state === "CLOSED" || !(await holds(pull))) continue;
        covered = true;
        if (pull.state === "MERGED") break;
        open.add(pull.url);
      }
      if (covered) continue;
      bad.push(pulls.some((pull) => pull.state === "OPEN") ? `${name} に push していないコミットがある` : `${name} に PR の無いコミットが${ahead}件`);
    }

    const unshipped = (reasons: string[]): WorktreeCheck => ({ state: "unshipped", why: [...reasons, uncommitted].filter(Boolean).join("、"), mark });
    if (bad.length > 0) return unshipped(bad);
    if (changed > 0) return unshipped([open.size > 0 ? `${branch} の PR に入っていない` : branch === "HEAD" ? "ブランチの無い状態" : `${branch} に`]);
    const [url, ...more] = [...open];
    if (url) return { state: "in_pr", url, ...(more.length > 0 ? { more } : {}) };
    return { state: "resolved" };
  } catch (error) {
    return { state: "unknown", why: why(String(error)), mark };
  }
}
