import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Attention, type AttentionSource } from "../src/server/attention.ts";
import { checkWorktree, runCommand, type Command } from "../src/server/probe.ts";
import type { LogEvent, PersistedBody } from "../src/shared/protocol.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "cos-attention-"));
  dirs.push(dir);
  return dir;
};

let clock = 0;
const events = (...bodies: PersistedBody[]): LogEvent[] =>
  bodies.map((body) => ({ ...body, seq: ++clock, at: new Date(Date.UTC(2026, 0, 1, 0, 0, clock)).toISOString() }) as LogEvent);
const ask = (text = "頼む"): PersistedBody => ({ kind: "user_queued", messageId: `m${++clock}`, text });
const replied = (status: "done" | "error" | "usage_limit" | "aborted" = "done"): PersistedBody => ({ kind: "run_finished", status, durationMs: 1 });
const started = (jobId: string, parentJobId?: string): PersistedBody => ({ kind: "job_started", jobId, botId: "implementer", description: "直す", prompt: "p", detached: true, ...(parentJobId ? { parentJobId } : {}) });
const finished = (jobId: string, status: "done" | "error" | "aborted" = "done", reply = ""): PersistedBody => ({ kind: "job_finished", jobId, botId: "implementer", status, reply });
const bash = (id: string, command: string, output: string, isError = false): PersistedBody[] => [
  { kind: "tool_call", id, name: "Bash", input: { command }, jobId: "j" },
  { kind: "tool_result", id, output, isError, jobId: "j" },
];
const PR = "https://github.com/alice/demo/pull/7";

type World = { log: LogEvent[]; running: boolean; damaged?: boolean; lastStatus?: string };

function setup(world: World, options: { home?: string; command?: Command; roots?: string[]; now?: () => number } = {}) {
  const home = options.home ?? temp();
  const source: AttentionSource = {
    conversations: () => [{ id: "c1", title: "会話1", running: world.running, replying: false, lastStatus: world.lastStatus }],
    events: () => ({ events: world.log, damaged: world.damaged ?? false }),
    isRunning: () => world.running,
    waiting: () => 0,
  };
  const command: Command = options.command ?? (async () => ({ code: 1, stdout: "", stderr: "gh: not logged in" }));
  const attention = new Attention(home, source, { roots: options.roots ?? [], owner: "alice", command, now: options.now });
  const look = async () => {
    attention.state();
    await attention.settled();
    return attention.state().items;
  };
  // サーバーを立て直したときと同じく、控えのファイルから作り直す。
  const restart = () => setup(world, { ...options, home });
  const ack = (kind: string) => {
    const item = attention.state().items.find((candidate) => candidate.kind === kind)!;
    attention.ack(item.key, item.fingerprint);
  };
  return { attention, look, restart, ack, home };
}

const kinds = async (subject: { look: () => Promise<{ kind: string }[]> }) => (await subject.look()).map((item) => item.kind);

const gh = (pull: { state: string; headRefOid: string } | "fail"): Command => async () =>
  pull === "fail" ? { code: 1, stdout: "", stderr: "HTTP 502" } : { code: 0, stdout: JSON.stringify(pull), stderr: "" };

describe("確認待ち", () => {
  test("終わると出て、読んでも時間が経っても立て直しても残り、次の文を送ると消える", async () => {
    let now = 0;
    const world: World = { log: events(ask(), started("j"), finished("j"), replied()), running: false };
    const subject = setup(world, { now: () => now });
    expect(await kinds(subject)).toEqual(["review"]);
    now += 30 * 24 * 3600_000;
    expect(await kinds(subject)).toEqual(["review"]);
    expect(await kinds(subject.restart())).toEqual(["review"]);
    world.log.push(...events(ask("マージして")));
    expect(await kinds(subject)).toEqual([]);
  });

  test("対応済みは立て直しても効き、次に終わった仕事はまた出る", async () => {
    const world: World = { log: events(ask(), replied()), running: false };
    const subject = setup(world);
    subject.ack("review");
    expect(await kinds(subject.restart())).toEqual([]);
    world.log.push(...events(finished("x"), replied()));
    expect(await kinds(subject.restart())).toEqual(["review"]);
  });

  test("仕事の前に送った文と、取り消した文では消えない", async () => {
    const world: World = { log: events(ask(), ask("先に送った"), replied()), running: false };
    const subject = setup(world);
    expect(await kinds(subject)).toEqual(["review"]);
    world.log.push(...events({ kind: "user_queued", messageId: "x", text: "やめる" }, { kind: "user_canceled", messageId: "x" }));
    expect(await kinds(subject)).toEqual(["review"]);
  });

  test("端末で打った文でも消える", async () => {
    const world: World = { log: events(ask(), replied(), { kind: "user", text: "端末から" }), running: false };
    expect(await kinds(setup(world))).toEqual([]);
  });

  test("動いている間は、まだ確認待ちにしない", async () => {
    const world: World = { log: events(ask(), replied()), running: true };
    expect(await kinds(setup(world))).toEqual([]);
  });
});

describe("失敗と中断", () => {
  test("bot の失敗は、文を送っても残り、続きが終わるか対応済みで消える", async () => {
    const world: World = { log: events(ask(), started("j"), finished("j", "error"), replied(), ask("別の話"), replied()), running: false };
    const subject = setup(world);
    expect(await kinds(subject)).toEqual(["failed", "review"]);
    expect(await kinds(subject.restart())).toContain("failed");
    world.log.push(...events({ kind: "job_resumed", jobId: "j" }, finished("j")));
    expect(await kinds(subject)).not.toContain("failed");
  });

  test("対応済みにした後の、新しい失敗はまた出る", async () => {
    const world: World = { log: events(started("j"), finished("j", "aborted")), running: false };
    const subject = setup(world);
    subject.ack("failed");
    expect(await kinds(subject.restart())).toEqual([]);
    world.log.push(...events(started("k"), finished("k", "error")));
    const [item] = await subject.look();
    expect(item?.text).not.toContain("ほか");
  });

  test("終わりの記録が無い bot は、中断として出す", async () => {
    const world: World = { log: events(started("j")), running: false };
    expect(await kinds(setup(world))).toEqual(["failed"]);
  });

  test("bot の下の bot の失敗は、上の bot が受け取るので出さない", async () => {
    const world: World = { log: events(started("m"), started("w", "m"), finished("w", "error"), finished("m")), running: false };
    expect(await kinds(setup(world))).toEqual(["review"]);
  });

  test("CoS の返事の失敗は出て、次の返事がうまくいけば消える。持ち主が止めた返事は出さない", async () => {
    const world: World = { log: events(ask(), replied("usage_limit")), running: false };
    const subject = setup(world);
    expect(await kinds(subject)).toEqual(["failed"]);
    world.log.push(...events(ask(), replied()));
    expect(await kinds(subject)).toEqual(["review"]);
    world.log.push(...events(ask(), replied("aborted")));
    expect(await kinds(subject)).toEqual([]);
  });

  test("控えが壊れた会話は、確かめられないと出す", async () => {
    const [item] = await setup({ log: [], running: false, damaged: true }).look();
    expect(item).toMatchObject({ kind: "failed", check: "unknown" });
  });

  test("動いたことがあるのに控えが空の会話も、確かめられないと出す", async () => {
    expect((await setup({ log: [], running: false, lastStatus: "done" }).look())[0]).toMatchObject({ check: "unknown" });
    expect(await setup({ log: [], running: false }).look()).toEqual([]);
  });
});

describe("未マージの PR", () => {
  const made = () => events(ask(), ...bash("t", "gh pr create -R alice/demo --title x --body-file b", PR), replied(), ask("ありがとう"));

  test("開いている間は、次の文を送っても立て直しても残り、マージで消える", async () => {
    let now = 0;
    let pull = { state: "OPEN", headRefOid: "a" };
    const command: Command = async (cmd) => gh(pull)(cmd);
    const subject = setup({ log: made(), running: false }, { command, now: () => now });
    expect(await kinds(subject)).toEqual(["pr"]);
    expect(await kinds(subject.restart())).toEqual(["pr"]);
    pull = { state: "MERGED", headRefOid: "a" };
    now += 120_000;
    expect(await kinds(subject)).toEqual([]);
  });

  test("gh が失敗したら、問題なしとせず出したままにする", async () => {
    let now = 0;
    let pull: Parameters<typeof gh>[0] = "fail";
    const subject = setup({ log: made(), running: false }, { command: async (cmd) => gh(pull)(cmd), now: () => now });
    const [item] = await subject.look();
    expect(item).toMatchObject({ kind: "pr", check: "unknown" });
    pull = { state: "OPEN", headRefOid: "a" };
    now += 120_000;
    expect((await subject.look())[0]?.check).toBeUndefined();
    pull = "fail";
    now += 120_000;
    expect((await subject.look())[0]).toMatchObject({ kind: "pr", check: "unknown" });
  });

  test("確かめる前から出る", () => {
    const subject = setup({ log: made(), running: false }, { command: () => new Promise(() => {}) });
    expect(subject.attention.state().items[0]).toMatchObject({ kind: "pr", check: "pending" });
  });

  test("対応済みにした PR は、コミットが増えるとまた出る", async () => {
    let now = 0;
    let head = "a";
    const subject = setup({ log: made(), running: false }, { command: async (cmd) => gh({ state: "OPEN", headRefOid: head })(cmd), now: () => now });
    await subject.look();
    subject.ack("pr");
    expect(await kinds(subject)).toEqual([]);
    head = "b";
    now += 120_000;
    expect(await kinds(subject)).toEqual(["pr"]);
  });

  test("持ち主のリポジトリの PR は、報告の URL からも拾う。他人の URL は拾わない", async () => {
    const reply = `出した: ${PR} 参考: https://github.com/someone/else/pull/1`;
    const items = await setup({ log: events(started("j"), finished("j", "done", reply), ask()), running: false }, { command: gh({ state: "OPEN", headRefOid: "a" }) }).look();
    expect(items.map((item) => item.url)).toEqual([PR]);
  });
});

describe("対応済みの控え", () => {
  test("読めないときは、全部を出し直し、元の控えは残す", async () => {
    const home = temp();
    writeFileSync(join(home, "attention.json"), "{こわれた");
    const subject = setup({ log: events(ask(), replied()), running: false }, { home });
    expect(await kinds(subject)).toEqual(["review"]);
    expect(readdirSync(home).some((name) => name.startsWith("attention.json.damaged-"))).toBe(true);
  });
});

describe("PR になっていない変更", () => {
  async function repo() {
    const root = temp();
    const git = async (cwd: string, ...args: string[]) => {
      const result = await runCommand(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
      expect(result.code).toBe(0);
    };
    const main = join(root, "demo");
    mkdirSync(main);
    await git(main, "init", "-b", "main");
    await git(main, "commit", "--allow-empty", "-m", "first");
    await git(main, "update-ref", "refs/remotes/origin/main", "HEAD");
    const path = join(root, "demo.wt", "fix");
    await git(main, "worktree", "add", "-b", "fix", path);
    await git(main, "remote", "add", "origin", "https://github.com/alice/demo.git");
    return { root, path, git };
  }
  const withGh = (pulls: () => unknown[] | "fail"): Command => async (cmd) => {
    if (cmd[0] !== "gh") return runCommand(cmd);
    const answer = pulls();
    return answer === "fail" ? { code: 1, stdout: "", stderr: "HTTP 502" } : { code: 0, stdout: JSON.stringify(answer), stderr: "" };
  };

  test("未コミット、未 push、PR なし、PR に入った、gh の失敗を見分ける", async () => {
    const { root, path, git } = await repo();
    let pulls: unknown[] | "fail" = [];
    const check = () => checkWorktree(withGh(() => pulls), path, [root]);
    expect(await check()).toEqual({ state: "resolved" });
    writeFileSync(join(path, "a.txt"), "a");
    expect(await check()).toMatchObject({ state: "unshipped" });
    await git(path, "add", "a.txt");
    await git(path, "commit", "-m", "a");
    expect(await check()).toMatchObject({ state: "unshipped", why: expect.stringContaining("PR の無いコミットが1件") });
    pulls = "fail";
    expect(await check()).toMatchObject({ state: "unknown" });
    const head = (await runCommand(["git", "-C", path, "rev-parse", "HEAD"])).stdout;
    pulls = [{ url: PR, state: "OPEN", headRefOid: head }];
    expect(await check()).toEqual({ state: "in_pr", url: PR });
    pulls = [{ url: PR, state: "MERGED", headRefOid: head }];
    expect(await check()).toEqual({ state: "resolved" });
    // 閉じただけの PR は、出したことにしない。
    pulls = [{ url: PR, state: "CLOSED", headRefOid: head }];
    expect(await check()).toMatchObject({ state: "unshipped" });
  });

  test("消した worktree は片付いた。置き場の外と、相対パスは確かめられない", async () => {
    const { root, path } = await repo();
    expect(await checkWorktree(runCommand, join(root, "demo.wt", "gone"), [root])).toEqual({ state: "resolved" });
    expect(await checkWorktree(runCommand, path, [join(root, "other")])).toMatchObject({ state: "unknown" });
    expect(await checkWorktree(runCommand, "../demo.wt/fix", [root])).toMatchObject({ state: "unknown" });
    expect(await checkWorktree(runCommand, join(root, "nowhere", "x.wt", "y"), [root])).toMatchObject({ state: "unknown" });
  });

  test("bot が作った worktree の変更は、文を送っても立て直しても残り、消すと消える", async () => {
    const { root, path } = await repo();
    writeFileSync(join(path, "a.txt"), "a");
    let now = 0;
    const log = events(...bash("t", `git -C ${join(root, "demo")} worktree add -b fix ${path} origin/main`, "ok"), replied(), ask("次の話"));
    const subject = setup({ log, running: false }, { command: withGh(() => []), roots: [root], now: () => now });
    expect(await kinds(subject)).toEqual(["unshipped"]);
    expect(await kinds(subject.restart())).toEqual(["unshipped"]);
    rmSync(path, { recursive: true });
    now += 120_000;
    expect(await kinds(subject)).toEqual([]);
  });
});
