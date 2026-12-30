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
import { CONFINED, toolsPath, type Confine } from "./confine.ts";
import { needsContent, waitingPaths, type Change } from "./policy.ts";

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
  // 型検査、試験、ビルドの書ける場所を絞る。
  confine: Confine;
  // 自然に手が空くのを待つ長さ。過ぎたら、動いている返事と bot を区切りで止めて入れ替える。
  idleWaitMs?: number;
  // 止まり切るのを待つ長さ。過ぎたら後回しを解き、後でやり直す。
  pauseMs?: number;
  // 指示が効く長さ。更新役が消えたら、これを過ぎて後回しが解ける。
  controlTtlMs?: number;
  // サーバーが指示に応えるのを待つ長さ。
  ackMs?: number;
  healthTimeoutMs?: number;
  // 同じ pid で動き続けて、起動できたと数える長さ。
  stableMs?: number;
  now?: () => number;
};

type Failure = { stage: Stage; count: number; at: number; reason: string };
type Stage = "install" | "check" | "start";
type Approval = { sha: string; at: number };
type State = {
  phase: "idle" | "swapping" | "restarting" | "rolling_back";
  from?: string;
  to?: string;
  waitingSince?: number;
  // 別の場所で確かめ終わり、手が空くのを待っている版。
  verified?: string;
  failed: Record<string, Failure>;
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

// checkout に置いた hook は動かさない。
async function git(cwd: string, ...args: string[]): Promise<{ ok: boolean; out: string }> {
  const { code, out } = await exec(["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], cwd, { ...process.env, GIT_TERMINAL_PROMPT: "0" });
  return { ok: code === 0, out: out.trim() };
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

const exhausted = ({ count, stage }: Failure) => count >= TRIES[stage];

// 常駐のサーバーが動いている checkout。
class Checkout {
  constructor(private readonly repo: string) {}

  git(...args: string[]) {
    return git(this.repo, ...args);
  }

  async rev(name: string): Promise<string | undefined> {
    const found = await this.git("rev-parse", "--verify", "--quiet", `${name}^{commit}`);
    return found.ok ? found.out : undefined;
  }

  async ancestor(older: string, newer: string): Promise<boolean> {
    return (await this.git("merge-base", "--is-ancestor", older, newer)).ok;
  }

  async branch(): Promise<string> {
    return (await this.git("symbolic-ref", "--quiet", "--short", "HEAD")).out;
  }

  // main にいて、手元の変更が無く、target まで早送りできる。
  async blocked(target: string, running: string): Promise<string | undefined> {
    const current = await this.branch();
    if (current !== "main") return `checkout が main ではなく ${current || "どのブランチでもない状態"} になっています`;
    const status = await this.git("status", "--porcelain", "--untracked-files=normal");
    if (!status.ok) return "checkout の状態を読み込めません";
    if (status.out !== "") return `checkout に未コミットの変更があります: ${status.out.split("\n").slice(0, 3).join("、")}`;
    if (!(await this.ancestor("HEAD", target))) return "checkout の main に、origin/main に無いコミットがあります";
    if (!(await this.ancestor(running, target))) return "動いているバージョンから早送りできません";
    return undefined;
  }

  private async changes(from: string, to: string): Promise<Change[] | undefined> {
    const diff = await this.git("diff", "--raw", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", "--no-abbrev", from, to);
    if (!diff.ok) return undefined;
    const fields = diff.out.split("\0").filter((field) => field !== "");
    const list: Change[] = [];
    for (let i = 0; i < fields.length; i += 2) {
      const [oldMode = "", newMode = "", , , status = ""] = fields[i]!.slice(1).split(" ");
      list.push({ status, path: fields[i + 1]!, oldMode, newMode });
    }
    return list;
  }

  // 持ち主が確かめるまで反映しないファイル。差分を読めなければ undefined。
  async waitingPaths(from: string, to: string): Promise<string[] | undefined> {
    const list = await this.changes(from, to);
    if (!list) return undefined;
    const contents = new Map<string, string>();
    for (const { path } of list.filter(({ path, status }) => needsContent(path) && status !== "D")) {
      const shown = await this.git("cat-file", "blob", `${to}:${path}`);
      if (shown.ok) contents.set(path, shown.out);
    }
    return waitingPaths(list, (path) => contents.get(path));
  }

  // ff で from から to へ進めた分だけを戻す。--keep は、手元の変更を消す形になるときは何もせずに失敗する。
  async restoreHead(from: string, to: string): Promise<boolean> {
    const head = await this.rev("HEAD");
    if (head !== to) return head === from || !(await this.ancestor(to, "HEAD"));
    if ((await this.branch()) !== "main") return false;
    return (await this.git("reset", "--keep", from)).ok;
  }
}

// 1回分の更新。
class Round {
  private readonly dir: string;
  private readonly stage: string;
  private readonly previous: string;
  private readonly state: State;
  private readonly checkout: Checkout;

  constructor(private readonly options: Required<Updater>) {
    this.dir = updateDir(options.home);
    this.stage = join(this.dir, "stage");
    this.previous = join(this.dir, "previous");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.state = readJson<State>(this.statePath) ?? { phase: "idle", failed: {} };
    this.checkout = new Checkout(options.repo);
  }

  private get statePath(): string {
    return join(this.dir, "state.json");
  }

  private now(): number {
    return this.options.now();
  }

  private save(): void {
    writeJson(this.statePath, this.state);
  }

  private show(phase: UpdatePhase, more: { target?: string; reason?: string; command?: string } = {}): void {
    const { home, log } = this.options;
    const before = readJson<{ phase?: string; reason?: string; target?: string }>(statusFile(home));
    if (before?.phase !== phase || before.reason !== more.reason || before.target !== more.target) log(`${phase} ${more.target ? short(more.target) : ""} ${more.reason ?? ""}`.trim());
    writeJson(statusFile(home), { phase, ...more, applied: this.state.applied });
  }

  private hold(id: string, mode: Control["mode"]): void {
    writeJson(controlFile(this.options.home), { id, mode, until: this.now() + this.options.controlTtlMs } satisfies Control);
  }

  private release(): void {
    removeFile(controlFile(this.options.home));
  }

  // 手が空くのを待つのをやめ、サーバーの後回しを解く。
  private settle(): void {
    this.state.waitingSince = undefined;
    this.save();
    this.release();
  }

  private skip(reason: string, target?: string): void {
    this.settle();
    this.show("skipped", { target, reason });
  }

  // 直近に様子を書いたサーバー。常駐か、手で立てたかは問わない。
  private anyServer(): ServerStatus | undefined {
    const status = readJson<ServerStatus>(serverFile(this.options.home, this.options.port));
    return status && this.now() - status.updatedAt < FRESH_MS ? status : undefined;
  }

  private server(): ServerStatus | undefined {
    const status = this.anyServer();
    return status?.pid === this.options.launcher.pid() ? status : undefined;
  }

  private async restartServer(): Promise<void> {
    await this.options.launcher.restart().catch((error) => this.options.log(`起こし直せない: ${String(error)}`));
  }

  private fail(sha: string, stage: Stage, reason: string): void {
    const before = this.state.failed[sha];
    this.state.failed[sha] = { stage, count: (before?.stage === stage ? before.count : 0) + 1, at: this.now(), reason };
    this.save();
  }

  // 別の場所に取り出して確かめる。試験は、本物の HOME と COS_HOME を指さない環境で流す。
  private async verify(target: string): Promise<boolean> {
    rmSync(this.stage, { recursive: true, force: true });
    const cloned = await git(this.options.repo, "clone", "--quiet", "--local", "--no-checkout", this.options.repo, this.stage);
    if (!cloned.ok || !(await git(this.stage, "checkout", "--quiet", "--detach", target)).ok) {
      this.fail(target, "install", "別の場所に展開できません");
      return false;
    }
    const sandbox = join(this.dir, "stage-home");
    rmSync(sandbox, { recursive: true, force: true });
    const tmp = join(sandbox, "tmp");
    mkdirSync(tmp, { recursive: true });
    const { PATH, LANG } = process.env;
    const env = { PATH: toolsPath(PATH), LANG, TMPDIR: tmp, HOME: sandbox, COS_HOME: join(sandbox, ".cos"), BUN_INSTALL_CACHE_DIR: join(this.dir, "cache") };
    const bun = process.execPath;
    const steps: [Stage, string[]][] = [
      ["install", [bun, "install", "--frozen-lockfile"]],
      ["check", [bun, "run", "typecheck"]],
      ["check", [bun, "test"]],
      ["check", [bun, "run", "build"]],
    ];
    for (const [name, cmd] of steps) {
      const label = cmd.slice(1).join(" ");
      this.options.log(`確かめる ${short(target)}: bun ${label}`);
      // 依存の導入は、main に入った package.json と bun.lock だけで決まる。導入した後は、依存と控えに書かせない。
      const confined = async () => exec(this.options.confine(cmd, { stage: this.stage, scratch: sandbox, home: this.options.home }), this.stage, { ...env, [CONFINED]: "1" });
      const { code, out } = await (name === "install" ? exec(cmd, this.stage, env) : confined()).catch((error) => ({ code: 1, out: String(error) }));
      if (code === 0) continue;
      this.options.log(out.slice(-4000));
      this.fail(target, name, `bun ${label} が失敗しました`);
      return false;
    }
    if (!existsSync(join(this.stage, "dist", "web", "index.html"))) {
      this.fail(target, "check", "ビルド結果に画面のファイルがありません");
      return false;
    }
    return true;
  }

  // 退けてある前の依存と画面を戻す。何度呼んでも同じになる。
  private restoreFiles(): void {
    const { repo } = this.options;
    for (const name of SWAPPED) {
      if (!existsSync(join(this.previous, name))) continue;
      rmSync(join(repo, name), { recursive: true, force: true });
      move(join(this.previous, name), join(repo, name));
    }
  }

  // 版まで含めて、起動できたか。画面も配れることを見る。
  private async healthy(version: string, id: string): Promise<boolean> {
    const { port, healthTimeoutMs, stableMs } = this.options;
    // Mac が眠っていた間は、待った時間に数えない。
    let spent = 0;
    let last = this.now();
    let since: { pid: number; at: number } | undefined;
    while (spent < healthTimeoutMs) {
      spent += Math.min(this.now() - last, 5000);
      last = this.now();
      this.hold(id, "drain");
      const status = this.server();
      const answered =
        status?.version === version &&
        (await fetch(`http://127.0.0.1:${port}/api/state`, { signal: AbortSignal.timeout(3000) })
          .then(async (response) => response.ok && ((await response.json()) as { version?: string }).version === version)
          .catch(() => false)) &&
        (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) }).then((response) => response.ok).catch(() => false));
      if (!answered) since = undefined;
      else if (since?.pid !== status!.pid) since = { pid: status!.pid, at: this.now() };
      if (since && this.now() - since.at >= stableMs) return true;
      await Bun.sleep(Math.min(500, Math.max(20, stableMs / 4)));
    }
    return false;
  }

  private succeed(): void {
    this.state.applied = { version: this.state.to!, at: new Date(this.now()).toISOString() };
    this.state.phase = "idle";
    this.settle();
    rmSync(this.previous, { recursive: true, force: true });
    rmSync(this.stage, { recursive: true, force: true });
    this.show("current");
  }

  private async rollBack(reason: string): Promise<void> {
    const { from, to } = this.state as Required<Pick<State, "from" | "to">>;
    this.state.phase = "rolling_back";
    this.fail(to, "start", reason);
    this.hold(from, "drain");
    const command = this.options.command(to);
    const reset = await this.checkout.restoreHead(from, to);
    if (reset) this.restoreFiles();
    let back = false;
    if (reset) {
      await this.restartServer();
      back = await this.healthy(from, from);
    }
    this.state.phase = "idle";
    this.settle();
    const what = back ? `${short(to)} は起動できなかったので、${short(from)} に戻しました` : `${short(to)} の反映に失敗し、${short(from)} に戻しても起動を確認できません。手動で確認してください`;
    const told = reset ? what : `${what}。checkout に手元の変更があり、戻せません。`;
    this.state.failed[to]!.reason = told;
    this.save();
    this.show("rolled_back", { target: to, reason: told, command });
    await this.options.notify(`CoS の更新: ${what}`);
  }

  // 前の回が途中で終わった。
  private async resume(): Promise<void> {
    if (this.state.phase === "rolling_back") return this.rollBack(this.state.failed[this.state.to!]?.reason ?? "起動できなかった");
    if (this.state.phase === "restarting") {
      if (await this.healthy(this.state.to!, this.state.to!)) return this.succeed();
      return this.rollBack("反映後の起動を確かめられなかった");
    }
    // 入れ替えの途中。前の版に戻して、次の回でやり直す。
    this.hold(this.state.from!, "drain");
    if (!(await this.checkout.restoreHead(this.state.from!, this.state.to!))) {
      this.release();
      return this.show("skipped", { target: this.state.to, reason: "入れ替えの途中で停止し、checkout に手元の変更があるので戻せません" });
    }
    this.restoreFiles();
    if (this.server()?.version !== this.state.from) await this.restartServer();
    this.state.phase = "idle";
    this.save();
    this.release();
  }

  private async apply(running: string, target: string): Promise<void> {
    const { repo } = this.options;
    rmSync(this.previous, { recursive: true, force: true });
    Object.assign(this.state, { phase: "swapping", from: running, to: target, verified: undefined });
    this.save();
    const merged = await this.checkout.git("merge", "--ff-only", "--quiet", target);
    if (!merged.ok) {
      this.state.phase = "idle";
      this.save();
      this.release();
      return this.show("skipped", { target, reason: `早送りできません: ${merged.out.slice(0, 300)}` });
    }
    try {
      for (const name of SWAPPED) {
        if (existsSync(join(repo, name))) move(join(repo, name), join(this.previous, name));
        if (existsSync(join(this.stage, name))) move(join(this.stage, name), join(repo, name));
      }
    } catch (error) {
      return this.rollBack(`依存と画面を入れ替えられない: ${String(error)}`);
    }
    this.state.phase = "restarting";
    this.save();
    this.hold(target, "drain");
    this.show("applying", { target });
    await this.restartServer();
    if (await this.healthy(target, target)) return this.succeed();
    await this.rollBack("反映後の起動を確かめられなかった");
  }

  // 動いている常駐のサーバーの版。分からなければ、理由を出して undefined を返す。
  private runningVersion(): string | undefined {
    if (!this.options.launcher.installed()) return void this.skip("サーバーの常駐サービスが入っていません（bun run service install server）");
    const status = this.server();
    if (!status) {
      return void this.skip(this.anyServer() ? "常駐ではなく手動で起動したサーバーが動いています。停止して常駐サービスにすると、自動で更新されます" : "常駐サービスのサーバーが動いていないか、更新に対応する前のバージョンです。bun run service install server で再登録してください");
    }
    if (!status.version) return void this.skip("動いているサーバーのバージョンが分かりません");
    return status.version;
  }

  private async fetchMain(): Promise<string | undefined> {
    const fetched = await this.checkout.git("fetch", "--quiet", "origin", "main");
    const origin = await this.checkout.rev("refs/remotes/origin/main");
    return origin && (fetched.ok || this.state.verified) ? origin : void this.skip("origin/main を取得できません");
  }

  // 確かめ終わった版があれば、待っている間に main が進んでも、先にそれを反映する。
  private async nextVersion(running: string, origin: string): Promise<string> {
    const { verified } = this.state;
    return verified && verified !== running && (await this.checkout.ancestor(running, verified)) && (await this.checkout.ancestor(verified, origin)) ? verified : origin;
  }

  private async covers({ sha }: Approval, running: string, origin: string): Promise<boolean> {
    return sha !== running && (await this.checkout.rev(sha)) === sha && (await this.checkout.ancestor(running, sha)) && (await this.checkout.ancestor(sha, origin));
  }

  private gaveUp({ sha, at }: Approval): boolean {
    const past = this.state.failed[sha];
    return past !== undefined && exhausted(past) && at <= past.at;
  }

  // 反映してよい版。持ち主の許可が要れば、待っていることを出して undefined を返す。
  private async permitted(running: string, target: string, origin: string, approval: Approval | undefined): Promise<string | undefined> {
    const waiting = await this.checkout.waitingPaths(running, target);
    if (waiting === undefined) return void this.skip("差分を読み込めません", target);
    if (waiting.length === 0) return target;
    // 許可はそのコミットまで。後から増えた分には及ばない。試すのをやめた版に戻ると、直した版の許可を求められない。
    const approved = approval && (await this.covers(approval, running, origin)) ? approval : undefined;
    if (approved && (approved.sha === target || !this.gaveUp(approved))) return approved.sha;
    const more = waiting.length > SHOWN ? ` ほか${waiting.length - SHOWN}件` : "";
    this.settle();
    this.show("needs_owner", { target, reason: `bot が自分でマージでき、制限の外でコマンドを実行できるファイルが変わったので、持ち主の確認を待っています: ${waiting.slice(0, SHOWN).join("、")}${more}`, command: this.options.command(target) });
    return undefined;
  }

  // 前に失敗した版を、いま試してよいか。
  private mayTry(target: string, approval: Approval | undefined): boolean {
    const failed = this.state.failed[target];
    if (!failed) return true;
    // 失敗より後の許可は、もう一度試す指示。
    if (approval?.sha === target && approval.at > failed.at) {
      delete this.state.failed[target];
      return true;
    }
    if (exhausted(failed)) {
      this.release();
      this.show(failed.stage === "start" ? "rolled_back" : "failed", { target, reason: failed.reason, command: this.options.command(target) });
      return false;
    }
    return this.now() - failed.at >= RETRY_AFTER_MS;
  }

  private async verifiedAhead(target: string): Promise<boolean> {
    if (this.state.verified === target && existsSync(this.stage)) return true;
    this.release();
    this.state.verified = undefined;
    this.save();
    if (!(await this.verify(target))) {
      this.show("failed", { target, reason: this.state.failed[target]!.reason, command: this.options.command(target) });
      return false;
    }
    this.state.verified = target;
    this.save();
    return true;
  }

  private async answered(target: string, waitMs: number): Promise<boolean> {
    const closed = () => {
      const seen = this.server();
      return seen?.closed === true && seen.controlId === target;
    };
    for (const deadline = this.now() + waitMs; !closed() && this.now() < deadline; ) await Bun.sleep(100);
    return closed();
  }

  // サーバーが新しい仕事を止め、動いている仕事も終わったか、続きから動かせる形で止まった。
  private async closed(target: string): Promise<boolean> {
    const { idleWaitMs, ackMs, pauseMs } = this.options;
    this.state.waitingSince ??= this.now();
    this.save();
    if (this.now() - this.state.waitingSince < idleWaitMs) {
      this.hold(target, "when_idle");
      if (await this.answered(target, ackMs)) return true;
      this.show("waiting", { target, reason: "動いている返事と bot が終わるのを待っている" });
      return false;
    }
    // ここから持ち主の文を待たせるので、次の回に持ち越さず、この回の中で決める。
    this.hold(target, "pause");
    this.show("draining", { target, reason: "動いている返事と bot を、続きから動かせる形で止めている" });
    if (await this.answered(target, pauseMs)) return true;
    this.settle();
    this.show("waiting", { target, reason: "動いている返事と bot を止め切れなかったので、後でもう一度試す" });
    return false;
  }

  async run(): Promise<void> {
    if (this.state.phase !== "idle") return this.resume();
    const running = this.runningVersion();
    if (!running) return;
    const origin = await this.fetchMain();
    if (!origin) return;
    const next = await this.nextVersion(running, origin);
    if (next === running) {
      this.settle();
      return this.show("current");
    }
    const reason = await this.checkout.blocked(next, running);
    if (reason) return this.skip(reason, next);

    const approval = readJson<Approval>(approvalFile(this.options.home));
    const target = await this.permitted(running, next, origin, approval);
    if (!target || !this.mayTry(target, approval) || !(await this.verifiedAhead(target)) || !(await this.closed(target))) return;

    this.hold(target, "drain");
    const late = await this.checkout.blocked(target, running);
    if (late) return this.skip(late, target);
    await this.apply(running, target);
  }
}

export async function tick({ controlTtlMs = 5 * 60_000, ackMs = 5000, healthTimeoutMs = 40_000, stableMs = 10_000, idleWaitMs = 10 * 60_000, pauseMs = 60_000, now = Date.now, ...options }: Updater): Promise<void> {
  await new Round({ controlTtlMs, ackMs, healthTimeoutMs, stableMs, idleWaitMs, pauseMs, now, ...options }).run();
}
