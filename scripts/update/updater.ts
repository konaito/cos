// main の新しいコミットを、動いている仕事を止めずに反映する。bot ではなく、決まった手順だけを1回分ずつ進める。
// 途中で落ちても、次の回が state.json を見て戻すか仕上げる。node_modules を入れ替えるので、外の部品を読み込まない。
import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  approvalFile,
  controlFile,
  readJson,
  removeFile,
  serverFile,
  statusFile,
  updateDir,
  writeJson,
  type Control,
  type ServerStatus,
} from "../../src/server/updatefiles.ts";
import type { UpdatePhase } from "../../src/shared/protocol.ts";
import { waitingPaths, type Change } from "./policy.ts";

// 常駐のサーバーを扱う道。本物は launchd（cli.ts）。
export type Launcher = {
  installed: () => boolean;
  // 常駐が起こしたサーバーの pid。
  pid: () => number | undefined;
  restart: () => Promise<void>;
};

export type Updater = {
  repo: string;
  home: string;
  port: number;
  launcher: Launcher;
  log: (line: string) => void;
  notify: (text: string) => Promise<void>;
  // 画面に出す、持ち主が打つコマンド。
  command: (sha: string) => string;
  drainAfterMs: number;
  // 指示が効く長さ。更新役が消えたら、これを過ぎて後回しが解ける。
  controlTtlMs?: number;
  // サーバーが指示に応えるのを待つ長さ。
  ackMs?: number;
  healthTimeoutMs?: number;
  // 同じ pid で動き続けて、起動できたと数える長さ。
  stableMs?: number;
  now?: () => number;
};

type Stage = "install" | "check" | "start";
type State = {
  phase: "idle" | "swapping" | "restarting" | "rolling_back";
  from?: string;
  to?: string;
  waitingSince?: number;
  // 別の場所で確かめ終わり、手が空くのを待っている版。
  verified?: string;
  failed: Record<string, { stage: Stage; count: number; at: number; reason: string }>;
  applied?: { version: string; at: string };
};

// 同じコミットを試す回数。依存の導入は通信で落ちるので多め、起動の失敗は繰り返さない。
const TRIES: Record<Stage, number> = { install: 3, check: 2, start: 1 };
const RETRY_AFTER_MS = 10 * 60_000;
const STEP_TIMEOUT_MS = 15 * 60_000;
const SWAPPED = ["node_modules", join("dist", "web")];
const FRESH_MS = 15_000;
const SHOWN = 8;

const short = (sha: string) => sha.slice(0, 7);

async function exec(cmd: string[], cwd: string, env: Record<string, string | undefined>): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(cmd, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: STEP_TIMEOUT_MS, killSignal: "SIGKILL" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out: code === 0 ? out : `${out}${err}` };
}

export async function tick(options: Updater): Promise<void> {
  const { repo, home, port, launcher, log, drainAfterMs, controlTtlMs = 5 * 60_000, ackMs = 5000, healthTimeoutMs = 90_000, stableMs = 20_000, now = Date.now } = options;
  const dir = updateDir(home);
  const stage = join(dir, "stage");
  const previous = join(dir, "previous");
  const statePath = join(dir, "state.json");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const state: State = readJson<State>(statePath) ?? { phase: "idle", failed: {} };
  const save = () => writeJson(statePath, state);

  const show = (phase: UpdatePhase, more: { target?: string; reason?: string; command?: string } = {}) => {
    const before = readJson<{ phase?: string; reason?: string; target?: string }>(statusFile(home));
    if (before?.phase !== phase || before.reason !== more.reason || before.target !== more.target) log(`${phase} ${more.target ? short(more.target) : ""} ${more.reason ?? ""}`.trim());
    writeJson(statusFile(home), { phase, ...more, applied: state.applied });
  };
  const release = () => removeFile(controlFile(home));
  const hold = (id: string, mode: Control["mode"]) => writeJson(controlFile(home), { id, mode, until: now() + controlTtlMs } satisfies Control);

  // checkout に置いた hook は動かさない。
  const git = async (cwd: string, ...args: string[]) => {
    const { code, out } = await exec(["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], cwd, { ...process.env, GIT_TERMINAL_PROMPT: "0" });
    return { ok: code === 0, out: out.trim() };
  };
  const rev = async (name: string) => {
    const found = await git(repo, "rev-parse", "--verify", "--quiet", `${name}^{commit}`);
    return found.ok ? found.out : undefined;
  };
  const ancestor = async (older: string, newer: string) => (await git(repo, "merge-base", "--is-ancestor", older, newer)).ok;
  const branch = async () => (await git(repo, "symbolic-ref", "--quiet", "--short", "HEAD")).out;

  const server = () => {
    const status = readJson<ServerStatus>(serverFile(home, port));
    return status && now() - status.updatedAt < FRESH_MS && status.pid === launcher.pid() ? status : undefined;
  };

  // main にいて、手元の変更が無く、target まで早送りできる。
  async function blocked(target: string, running: string): Promise<string | undefined> {
    const current = await branch();
    if (current !== "main") return `checkout が main でなく ${current || "どのブランチでもない所"} にいる`;
    const status = await git(repo, "status", "--porcelain", "--untracked-files=normal");
    if (!status.ok) return "checkout の状態を読めない";
    if (status.out !== "") return `checkout に未コミットの変更がある: ${status.out.split("\n").slice(0, 3).join("、")}`;
    if (!(await ancestor("HEAD", target))) return "checkout の main に、origin/main に無いコミットがある";
    if (!(await ancestor(running, target))) return "動いている版から早送りできない";
    return undefined;
  }

  async function changes(from: string, to: string): Promise<string[] | undefined> {
    const diff = await git(repo, "diff", "--raw", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", "--no-abbrev", from, to);
    if (!diff.ok) return undefined;
    const fields = diff.out.split("\0").filter((field) => field !== "");
    const list: Change[] = [];
    for (let i = 0; i < fields.length; i += 2) {
      const [oldMode = "", newMode = "", , , status = ""] = fields[i]!.slice(1).split(" ");
      list.push({ status, path: fields[i + 1]!, oldMode, newMode });
    }
    const contents = new Map<string, string | undefined>();
    for (const { path } of list.filter(({ path }) => path === "package.json" || path.endsWith(".css"))) {
      for (const [side, commit] of [["old", from], ["new", to]] as const) {
        const shown = await git(repo, "cat-file", "blob", `${commit}:${path}`);
        contents.set(`${side}:${path}`, shown.ok ? shown.out : undefined);
      }
    }
    return waitingPaths(list, (side, path) => contents.get(`${side}:${path}`));
  }

  function fail(sha: string, stageName: Stage, reason: string): void {
    const before = state.failed[sha];
    state.failed[sha] = { stage: stageName, count: (before?.stage === stageName ? before.count : 0) + 1, at: now(), reason };
    save();
  }

  // 別の場所に取り出して確かめる。試験は、本物の HOME と COS_HOME を指さない環境で流す。
  async function verify(target: string): Promise<boolean> {
    rmSync(stage, { recursive: true, force: true });
    const cloned = await git(repo, "clone", "--quiet", "--local", "--no-checkout", repo, stage);
    if (!cloned.ok || !(await git(stage, "checkout", "--quiet", "--detach", target)).ok) {
      fail(target, "install", "別の場所に取り出せない");
      return false;
    }
    const sandbox = join(dir, "stage-home");
    rmSync(sandbox, { recursive: true, force: true });
    mkdirSync(sandbox, { recursive: true });
    const { PATH, LANG, TMPDIR } = process.env;
    const env = { PATH, LANG, TMPDIR, HOME: sandbox, COS_HOME: join(sandbox, ".cos"), BUN_INSTALL_CACHE_DIR: join(dir, "cache") };
    const bun = process.execPath;
    const steps: [Stage, string[]][] = [
      ["install", [bun, "install", "--frozen-lockfile"]],
      ["check", [bun, "run", "typecheck"]],
      ["check", [bun, "test"]],
      ["check", [bun, "run", "build"]],
    ];
    for (const [name, cmd] of steps) {
      const label = cmd.slice(1).join(" ");
      log(`確かめる ${short(target)}: bun ${label}`);
      const { code, out } = await exec(cmd, stage, env);
      if (code === 0) continue;
      log(out.slice(-4000));
      fail(target, name, `bun ${label} が失敗した`);
      return false;
    }
    if (!existsSync(join(stage, "dist", "web", "index.html"))) {
      fail(target, "check", "ビルドに画面が無い");
      return false;
    }
    return true;
  }

  function move(from: string, to: string): void {
    mkdirSync(dirname(to), { recursive: true });
    try {
      renameSync(from, to);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      cpSync(from, to, { recursive: true, verbatimSymlinks: true });
      rmSync(from, { recursive: true, force: true });
    }
  }

  // 退けてある前の依存と画面を戻す。何度呼んでも同じになる。
  function restoreFiles(): void {
    for (const name of SWAPPED) {
      if (!existsSync(join(previous, name))) continue;
      rmSync(join(repo, name), { recursive: true, force: true });
      move(join(previous, name), join(repo, name));
    }
  }

  // ff で進めた分だけを戻す。--keep は、手元の変更を消す形になるときは何もせずに失敗する。
  async function restoreHead(): Promise<boolean> {
    const head = await rev("HEAD");
    if (head !== state.to) return head === state.from || !(await ancestor(state.to!, "HEAD"));
    if ((await branch()) !== "main") return false;
    return (await git(repo, "reset", "--keep", state.from!)).ok;
  }

  // 版まで含めて、起動できたか。画面も配れることを見る。
  async function healthy(version: string, id: string): Promise<boolean> {
    // Mac が眠っていた間は、待った時間に数えない。
    let spent = 0;
    let last = now();
    let since: { pid: number; at: number } | undefined;
    while (spent < healthTimeoutMs) {
      spent += Math.min(now() - last, 5000);
      last = now();
      hold(id, "drain");
      const status = server();
      const answered =
        status?.version === version &&
        (await fetch(`http://127.0.0.1:${port}/api/state`, { signal: AbortSignal.timeout(3000) })
          .then(async (response) => response.ok && ((await response.json()) as { version?: string }).version === version)
          .catch(() => false)) &&
        (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) }).then((response) => response.ok).catch(() => false));
      if (!answered) since = undefined;
      else if (since?.pid !== status!.pid) since = { pid: status!.pid, at: now() };
      if (since && now() - since.at >= stableMs) return true;
      await Bun.sleep(Math.min(500, Math.max(20, stableMs / 4)));
    }
    return false;
  }

  function succeed(): void {
    state.applied = { version: state.to!, at: new Date(now()).toISOString() };
    state.phase = "idle";
    state.waitingSince = undefined;
    save();
    release();
    rmSync(previous, { recursive: true, force: true });
    rmSync(stage, { recursive: true, force: true });
    show("current");
  }

  async function rollBack(reason: string): Promise<void> {
    const { from, to } = state as Required<Pick<State, "from" | "to">>;
    state.phase = "rolling_back";
    fail(to, "start", reason);
    hold(from, "drain");
    const command = options.command(to);
    const reset = await restoreHead();
    if (reset) restoreFiles();
    let back = false;
    if (reset) {
      await launcher.restart().catch((error) => log(`起こし直せない: ${String(error)}`));
      back = await healthy(from, from);
    }
    state.phase = "idle";
    state.waitingSince = undefined;
    save();
    release();
    const what = back ? `${short(to)} は起動できなかったので、${short(from)} に戻した` : `${short(to)} の反映に失敗し、${short(from)} に戻しても起動を確かめられない。手で確かめる`;
    const told = reset ? what : `${what}（checkout に手元の変更があり、戻せない）`;
    state.failed[to]!.reason = told;
    save();
    show("rolled_back", { target: to, reason: told, command });
    await options.notify(`CoS の更新: ${what}`);
  }

  // 前の回が途中で終わった。
  async function resume(): Promise<void> {
    if (state.phase === "rolling_back") return rollBack(state.failed[state.to!]?.reason ?? "起動できなかった");
    if (state.phase === "restarting") {
      if (await healthy(state.to!, state.to!)) return succeed();
      return rollBack("反映後の起動を確かめられなかった");
    }
    // 入れ替えの途中。前の版に戻して、次の回でやり直す。
    hold(state.from!, "drain");
    if (!(await restoreHead())) {
      release();
      return show("skipped", { target: state.to, reason: "入れ替えの途中で止まり、checkout に手元の変更があるので戻せない" });
    }
    restoreFiles();
    if (server()?.version !== state.from) await launcher.restart().catch((error) => log(`起こし直せない: ${String(error)}`));
    state.phase = "idle";
    save();
    release();
  }

  async function apply(running: string, target: string): Promise<void> {
    rmSync(previous, { recursive: true, force: true });
    Object.assign(state, { phase: "swapping", from: running, to: target, verified: undefined });
    save();
    const merged = await git(repo, "merge", "--ff-only", "--quiet", target);
    if (!merged.ok) {
      state.phase = "idle";
      save();
      release();
      return show("skipped", { target, reason: `早送りできない: ${merged.out.slice(0, 300)}` });
    }
    try {
      for (const name of SWAPPED) {
        if (existsSync(join(repo, name))) move(join(repo, name), join(previous, name));
        if (existsSync(join(stage, name))) move(join(stage, name), join(repo, name));
      }
    } catch (error) {
      return rollBack(`依存と画面を入れ替えられない: ${String(error)}`);
    }
    state.phase = "restarting";
    save();
    hold(target, "drain");
    show("applying", { target });
    await launcher.restart().catch((error) => log(`起こし直せない: ${String(error)}`));
    if (await healthy(target, target)) return succeed();
    await rollBack("反映後の起動を確かめられなかった");
  }

  if (state.phase !== "idle") return resume();

  const skip = (reason: string, target?: string) => {
    state.waitingSince = undefined;
    save();
    release();
    show("skipped", { target, reason });
  };

  if (!launcher.installed()) return skip("サーバーの常駐が入っていない（bun run service install server）");
  const status = server();
  if (!status) {
    const other = readJson<ServerStatus>(serverFile(home, port));
    const manual = other && now() - other.updatedAt < FRESH_MS;
    return skip(manual ? "常駐ではなく手で立てたサーバーが動いている。止めて常駐にすると、自動で更新する" : "常駐のサーバーが動いていないか、更新に対応する前の版。bun run service install server で入れ直す");
  }
  const running = status.version;
  if (!running) return skip("動いているサーバーの版が分からない");

  const fetched = await git(repo, "fetch", "--quiet", "origin", "main");
  const origin = await rev("refs/remotes/origin/main");
  if (!origin || (!fetched.ok && !state.verified)) return skip("origin/main を取れない");
  // 確かめ終わった版があれば、待っている間に main が進んでも、先にそれを反映する。
  const kept = state.verified;
  let target = kept && kept !== running && (await ancestor(running, kept)) && (await ancestor(kept, origin)) ? kept : origin;
  if (target === running) {
    state.waitingSince = undefined;
    save();
    release();
    return show("current");
  }
  const reason = await blocked(target, running);
  if (reason) return skip(reason, target);

  const approval = readJson<{ sha: string; at: number }>(approvalFile(home));
  const approved = approval && approval.sha !== running && (await rev(approval.sha)) === approval.sha && (await ancestor(running, approval.sha)) && (await ancestor(approval.sha, origin)) ? approval : undefined;
  const exhausted = ({ count, stage: name }: State["failed"][string]) => count >= TRIES[name];
  const gaveUp = ({ sha, at }: { sha: string; at: number }) => {
    const past = state.failed[sha];
    return past !== undefined && exhausted(past) && at <= past.at;
  };
  const waiting = await changes(running, target);
  if (waiting === undefined) return skip("差分を読めない", target);
  if (waiting.length > 0 && target !== approved?.sha) {
    // 許可はそのコミットまで。後から増えた分には及ばない。試すのをやめた版に戻ると、直した版の許可を求められない。
    if (approved && !gaveUp(approved)) target = approved.sha;
    else {
      const more = waiting.length > SHOWN ? ` ほか${waiting.length - SHOWN}件` : "";
      state.waitingSince = undefined;
      save();
      release();
      return show("needs_owner", { target, reason: `柵、権限、更新の仕組みなどに触るので、持ち主の確認を待っている: ${waiting.slice(0, SHOWN).join("、")}${more}`, command: options.command(target) });
    }
  }

  const failed = state.failed[target];
  // 失敗より後の許可は、もう一度試す指示。
  if (failed && approval?.sha === target && approval.at > failed.at) delete state.failed[target];
  else if (failed && exhausted(failed)) {
    release();
    return show(failed.stage === "start" ? "rolled_back" : "failed", { target, reason: failed.reason, command: options.command(target) });
  } else if (failed && now() - failed.at < RETRY_AFTER_MS) return;

  if (state.verified !== target || !existsSync(stage)) {
    release();
    state.verified = undefined;
    save();
    if (!(await verify(target))) return show("failed", { target, reason: state.failed[target]!.reason, command: options.command(target) });
    state.verified = target;
    save();
  }

  state.waitingSince ??= now();
  save();
  const draining = now() - state.waitingSince >= drainAfterMs;
  hold(target, draining ? "drain" : "when_idle");
  const closed = () => {
    const seen = server();
    return seen?.closed === true && seen.controlId === target;
  };
  for (const deadline = now() + ackMs; !closed() && now() < deadline; ) await Bun.sleep(100);
  if (!closed()) return show(draining ? "draining" : "waiting", { target, reason: "動いている返事と bot が終わるのを待っている" });
  hold(target, "drain");
  const late = await blocked(target, running);
  if (late) return skip(late, target);
  await apply(running, target);
}
