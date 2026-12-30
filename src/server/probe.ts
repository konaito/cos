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
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function ask(command: Command, cmd: string[]): Promise<string> {
  const { code, stdout, stderr } = await command(cmd);
  if (code !== 0) throw new Error(`${cmd[0]} が失敗しました: ${why(stderr || stdout || `終了コード ${code}`)}`);
  return stdout;
}

type Pull = { url: string; state: "OPEN" | "MERGED" | "CLOSED"; headRefOid: string };
const STATES = new Set(["OPEN", "MERGED", "CLOSED"]);

function pullOf(value: unknown): Pull {
  const pull = value as Partial<Pull> | null;
  if (!pull || !STATES.has(pull.state ?? "") || typeof pull.headRefOid !== "string") throw new Error("gh の返事を解釈できません");
  return pull as Pull;
}

export async function checkPr(command: Command, url: string): Promise<PrCheck> {
  try {
    const pull = pullOf(JSON.parse(await ask(command, ["gh", "pr", "view", url, "--json", "state,headRefOid"])));
    return { state: pull.state, head: pull.headRefOid };
  } catch (error) {
    return { state: "unknown", why: why(messageOf(error)) };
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
  if (listed.code !== 0 && listed.code !== 1) throw new Error(`git の設定を読み込めません: ${why(listed.stderr)}`);
  const names = new Set(listed.stdout.split("\0").flatMap((key) => (key.startsWith("filter.") ? [key.slice("filter.".length, key.lastIndexOf("."))] : [])));
  return [...names].flatMap((name) => {
    if (name.includes("=")) throw new Error("無効にできない filter の設定があるので、git を実行しません");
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

type Place = { path: string; dir: string; exists: boolean };

// git は置き場の設定でコマンドを動かせるので、bot の仕事の置き場（roots）と、そこに worktree を置くリポジトリの外では動かさない。
function placeOf(written: string, roots: string[], repo: string | undefined): Place | WorktreeCheck {
  const path = expandHome(written);
  if (!isAbsolute(path) || path.includes("$")) return { state: "unknown", why: "場所が絶対パスでないので確認できません" };
  const exists = existsSync(path);
  // 消した worktree は、本体のリポジトリに残ったコミットを調べる。
  const found = exists ? real(path) : (repo ?? /^(.+?)\.wt\//.exec(path)?.[1]);
  if (!exists && (!found || !existsSync(join(found, ".git")))) {
    // 置き場ごと見えないときは、消したのか読めないのかが分からない。
    return existsSync(dirname(path)) && !repo ? { state: "resolved" } : { state: "unknown", why: "場所が見つかりません" };
  }
  const dir = real(found!);
  const allowed = roots.some((root) => inside(real(root), dir) || (!exists && real(root) === `${dir}.wt`));
  return allowed ? { path, dir, exists } : { state: "unknown", why: "bot の作業場所の外なので確認しません" };
}

// run は終了コードも返す。read は、失敗したら投げる。
type Git = { run: (...args: string[]) => ReturnType<Command>; read: (...args: string[]) => Promise<string> };

async function gitIn(command: Command, dir: string): Promise<Git> {
  const base = ["git", ...SAFE, ...(await withoutFilters(command, dir)), "--no-optional-locks", "-C", dir];
  return { run: (...args) => command([...base, ...args]), read: (...args) => ask(command, [...base, ...args]) };
}

type Seen = { branch?: string; changed: number; dirty: string };

async function look(git: Git, dir: string, tracked: Tracked): Promise<Seen> {
  const { tips } = tracked;
  const head = await git.read("rev-parse", "HEAD");
  const branch = await git.read("rev-parse", "--abbrev-ref", "HEAD");
  // サブモジュールの中では git status を動かさない（中の設定までは無効にできないため）。
  const { count, mark } = fingerprintOf(dir, await git.read("status", "--porcelain", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=dirty"));
  const common = await git.read("rev-parse", "--path-format=absolute", "--git-common-dir");
  if (basename(common) === ".git") tracked.repo = dirname(common);
  if (branch === "HEAD") tips.HEAD = head;
  else {
    delete tips.HEAD;
    tips[branch] = head;
  }
  // この worktree で離れたブランチとコミットは、HEAD の履歴に残る。
  const log = await git.run("reflog", "show", "--format=%gs", "HEAD");
  for (const line of log.stdout.split("\n")) {
    const moved = /^checkout: moving from (\S+) to (\S+)$/.exec(line);
    for (const name of moved?.slice(1) ?? []) tips[name] ??= SHA.test(name) ? name : "";
  }
  // 変更が無いときは空にして、置き場を消しただけで指紋が変わらないようにする。
  return { branch, changed: count, dirty: count > 0 ? mark : "" };
}

async function refreshTips(git: Git, tips: Tracked["tips"]): Promise<void> {
  for (const key of Object.keys(tips)) {
    if (key === "HEAD" || SHA.test(key)) continue;
    const now = await git.run("rev-parse", "--verify", "-q", `refs/heads/${key}^{commit}`);
    if (now.code === 0) tips[key] = now.stdout;
    // 一度も見ていない名前は、ブランチではない。
    else if (!tips[key]) delete tips[key];
  }
}

function pullFinder(command: Command, git: Git, base: string, branches: string[]): (sha: string) => Promise<Pull[]> {
  const asked = new Map<string, Pull[]>();
  let repo: string | undefined | null = null;
  return async (sha) => {
    if (repo === null) repo = /github\.com[:/]([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec((await git.run("remote", "get-url", "origin")).stdout)?.[1];
    if (!repo) return [];
    const remotes = (await git.read("for-each-ref", "--format=%(refname:lstrip=3)", "--contains", sha, "refs/remotes/origin")).split("\n").filter((ref) => ref !== "" && ref !== "HEAD" && `origin/${ref}` !== base);
    const pulls: Pull[] = [];
    for (const candidate of [...new Set([...branches, ...remotes])].slice(0, 10)) {
      let listed = asked.get(candidate);
      if (!listed) {
        const answer: unknown = JSON.parse(await ask(command, ["gh", "pr", "list", "-R", repo, "--head", candidate, "--state", "all", "--json", "url,state,headRefOid"]));
        if (!Array.isArray(answer)) throw new Error("gh の返事を解釈できません");
        asked.set(candidate, (listed = answer.map(pullOf)));
      }
      pulls.push(...listed);
    }
    return pulls;
  };
}

async function holding(git: Git, pulls: Pull[], sha: string): Promise<Pull[]> {
  const found: Pull[] = [];
  for (const pull of pulls) {
    // PR の先頭がこのコミットか、その先にあれば、中身は PR に入っている。
    if (pull.state === "CLOSED" || !(pull.headRefOid === sha || (await git.run("merge-base", "--is-ancestor", sha, pull.headRefOid)).code === 0)) continue;
    found.push(pull);
    if (pull.state === "MERGED") break;
  }
  return found;
}

// PR に入っていないコミットの理由（loose）と、中身が入っている開いた PR（open）。
async function commitsOf(command: Command, git: Git, tips: Tracked["tips"]): Promise<{ loose: string[]; open: string[] }> {
  const loose: string[] = [];
  const open = new Set<string>();
  const base = (await git.run("symbolic-ref", "--short", "refs/remotes/origin/HEAD")).stdout || "origin/main";
  const branches = Object.keys(tips).filter((key) => key !== "HEAD" && !SHA.test(key));
  const pullsWith = pullFinder(command, git, base, branches);
  const checked = new Set<string>();
  // ブランチを先に見て、同じコミットはブランチの名前で知らせる。
  for (const key of [...branches, ...Object.keys(tips).filter((key) => !branches.includes(key))]) {
    const sha = tips[key]!;
    // 空は、確かめている間に足された名前。次の回で調べる。
    if (!sha || checked.has(sha)) continue;
    checked.add(sha);
    const ahead = Number(await git.read("rev-list", "--count", `${base}..${sha}`));
    if (!Number.isInteger(ahead)) throw new Error("コミット数を取得できません");
    if (ahead === 0) continue;
    const pulls = await pullsWith(sha);
    const held = await holding(git, pulls, sha);
    for (const pull of held) if (pull.state === "OPEN") open.add(pull.url);
    if (held.length > 0) continue;
    const where = branches.includes(key) ? `${key} に ` : "ブランチの無い状態で、";
    loose.push(pulls.some((pull) => pull.state === "OPEN") ? `${where}push していないコミットがあります` : `${where}PR の無いコミットが${ahead}件あります`);
  }
  return { loose, open: [...open] };
}

export async function checkWorktree(command: Command, written: string, roots: string[], tracked: Tracked = { tips: {} }): Promise<WorktreeCheck> {
  const place = placeOf(written, roots, tracked.repo);
  if ("state" in place) return place;
  const { path, dir, exists } = place;
  let mark = "";
  try {
    const git = await gitIn(command, dir);
    const { tips } = tracked;
    if (!exists && Object.keys(tips).length === 0) tips[basename(path)] = "";
    const { branch, changed, dirty }: Seen = exists ? await look(git, dir, tracked) : { changed: 0, dirty: "" };
    await refreshTips(git, tips);
    mark = `${[...new Set(Object.values(tips).filter(Boolean))].sort().join(",")}:${dirty}`;
    const { loose, open } = await commitsOf(command, git, tips);

    const uncommitted = changed > 0 ? `コミットしていない変更が${changed}件あります` : "";
    const unshipped = (reasons: string[]): WorktreeCheck => ({ state: "unshipped", why: reasons.filter(Boolean).join("。"), mark });
    if (loose.length > 0) return unshipped([...loose, uncommitted]);
    if (changed > 0) {
      const lead = branch === "HEAD" ? "ブランチの無い状態で、" : open.length > 0 ? `${branch} の PR に入っていない、` : `${branch} に`;
      return unshipped([lead + uncommitted]);
    }
    const [url, ...more] = open;
    if (url) return { state: "in_pr", url, ...(more.length > 0 ? { more } : {}) };
    return { state: "resolved" };
  } catch (error) {
    return { state: "unknown", why: why(messageOf(error)), mark };
  }
}
