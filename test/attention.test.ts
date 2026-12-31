import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Attention, type AttentionSource } from "../src/server/attention.ts";
import { checkPr, checkWorktree, runCommand, type Command } from "../src/server/probe.ts";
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

// live は、動いている bot の ID。無ければ、会話が動いている間は全部の bot が動いている。
type World = { log: LogEvent[]; running: boolean; live?: string[]; damaged?: boolean; lastStatus?: string };

function setup(world: World, options: { home?: string; command?: Command; roots?: string[]; now?: () => number } = {}) {
  const home = options.home ?? temp();
  const source: AttentionSource = {
    conversations: () => [{ id: "c1", title: "会話1", running: world.running, replying: false, lastStatus: world.lastStatus }],
    events: () => ({ events: world.log, damaged: world.damaged ?? false }),
    isRunning: (_, jobId) => world.live?.includes(jobId) ?? world.running,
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

type Fake = { url?: string; state: string; headRefOid: string };
// gh api -i の返事。REST の PR の形で返す。
const rest = (pull: Fake, ref: string) => ({
  number: Number(/\d+$/.exec(pull.url ?? PR)![0]),
  html_url: pull.url ?? PR,
  state: pull.state === "OPEN" ? "open" : "closed",
  merged_at: pull.state === "MERGED" ? "2026-01-01T00:00:00Z" : null,
  updated_at: "2026-01-01T00:00:00Z",
  head: { sha: pull.headRefOid, ref },
});
const gh = (answer: Fake | unknown[] | "fail"): Command => async (cmd) => {
  if (answer === "fail") return { code: 1, stdout: "", stderr: "HTTP 502" };
  const ref = /[?&]head=[^:&]+:([^&]+)/.exec(cmd[3] ?? "")?.[1] ?? "fix";
  const body = Array.isArray(answer) ? answer.map((pull) => rest(pull as Fake, decodeURIComponent(ref))) : rest(answer, ref);
  const listing = (cmd[3] ?? "").includes("?");
  return { code: 0, stdout: `HTTP/2.0 200 OK\n\r\n${JSON.stringify(listing ? [body].flat() : [body].flat()[0])}`, stderr: "" };
};

async function makeRepo() {
  const root = realpathSync(temp());
  const git = async (cwd: string, ...args: string[]) => {
    const result = await runCommand(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
    expect(result.code, result.stderr).toBe(0);
    return result.stdout;
  };
  const main = join(root, "demo");
  mkdirSync(main);
  await git(main, "init", "-b", "main");
  await git(main, "commit", "--allow-empty", "-m", "first");
  await git(main, "update-ref", "refs/remotes/origin/main", "HEAD");
  await git(main, "remote", "add", "origin", "https://github.com/alice/demo.git");
  const path = join(root, "demo.wt", "fix");
  const add = () => git(main, "worktree", "add", "-b", "fix", path);
  const commit = (cwd = path) => git(cwd, "commit", "--allow-empty", "-m", "work");
  return { root, main, path, git, add, commit };
}
const answering = (pulls: () => unknown[] | "fail"): Command => async (cmd) => (cmd[0] === "gh" ? gh(pulls())(cmd) : runCommand(cmd));
const noPulls = answering(() => []);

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

  test("ターミナルで打った文でも消える", async () => {
    const world: World = { log: events(ask(), replied(), { kind: "user", text: "ターミナルから" }), running: false };
    expect(await kinds(setup(world))).toEqual([]);
  });

  test("会話が動いている間も、終わった返事は出る", async () => {
    const world: World = { log: events(ask(), replied()), running: true };
    expect(await kinds(setup(world))).toEqual(["review"]);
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

  test("止まったままの返事の失敗は、時間が経っても立て直しても残り、対応済みで消える", async () => {
    let now = 0;
    const world: World = { log: events(ask(), replied("usage_limit")), running: false };
    const subject = setup(world, { now: () => now });
    expect(await kinds(subject)).toEqual(["failed"]);
    now += 30 * 24 * 3600_000;
    expect(await kinds(subject.restart())).toEqual(["failed"]);
    subject.ack("failed");
    expect(await kinds(subject.restart())).toEqual([]);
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

  test("GitHub の上限の間は、前の結果を残し、まだ読んでいない PR は確かめていないと出す", async () => {
    let now = 0;
    let limited = false;
    const open = gh({ state: "OPEN", headRefOid: "a" });
    const command: Command = async (cmd) =>
      limited ? { code: 1, stdout: "HTTP/2.0 403 X\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 3600\r\n\r\n", stderr: "gh: HTTP 403" } : open(cmd);
    const world: World = { log: made(), running: false };
    const subject = setup(world, { command, now: () => now });
    await subject.look();
    limited = true;
    now += 120_000;
    expect((await subject.look())[0]).toMatchObject({ kind: "pr" });
    expect((await subject.look())[0]?.check).toBeUndefined();
    world.log.push(...events(...bash("u", "gh pr create -R alice/other --fill", "https://github.com/alice/other/pull/1")));
    now += 120_000;
    expect((await subject.look()).filter((item) => item.kind === "pr").map((item) => item.check)).toContain("unknown");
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
  test("未コミット、未 push、PR なし、PR に入った、gh の失敗を見分ける", async () => {
    const { root, path, git, add } = await makeRepo();
    await add();
    let pulls: unknown[] | "fail" = [];
    const check = () => checkWorktree(answering(() => pulls), path, [root]);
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
    const { root, path, add } = await makeRepo();
    await add();
    expect(await checkWorktree(runCommand, join(root, "demo.wt", "gone"), [root])).toEqual({ state: "resolved" });
    expect(await checkWorktree(runCommand, path, [join(root, "other")])).toMatchObject({ state: "unknown" });
    expect(await checkWorktree(runCommand, "../demo.wt/fix", [root])).toMatchObject({ state: "unknown" });
    expect(await checkWorktree(runCommand, join(root, "nowhere", "x.wt", "y"), [root])).toMatchObject({ state: "unknown" });
  });

  test("bot が作った worktree の変更は、文を送っても立て直しても残り、消すと消える", async () => {
    const { root, path, add } = await makeRepo();
    await add();
    writeFileSync(join(path, "a.txt"), "a");
    let now = 0;
    const log = events(...bash("t", `git -C ${join(root, "demo")} worktree add -b fix ${path} origin/main`, "ok"), replied(), ask("次の話"));
    const subject = setup({ log, running: false }, { command: noPulls, roots: [root], now: () => now });
    expect(await kinds(subject)).toEqual(["unshipped"]);
    expect(await kinds(subject.restart())).toEqual(["unshipped"]);
    rmSync(path, { recursive: true });
    now += 120_000;
    expect(await kinds(subject)).toEqual([]);
  });
});

// 指摘ごとの再現。
describe("ほかの仕事が動いていても出る", () => {
  test("1体が終わって CoS がまとめを返した後、別の bot が動いていても確認待ちが出る", async () => {
    const world: World = { log: events(ask(), started("a"), started("b"), finished("a"), { kind: "notices", jobIds: ["a"] }, replied()), running: true, live: ["b"] };
    const subject = setup(world);
    expect(await kinds(subject)).toEqual(["review"]);
    expect(await kinds(subject.restart())).toEqual(["review"]);
    subject.ack("review");
    expect(await kinds(subject.restart())).toEqual([]);
  });
});

describe("解消した失敗は、一覧から消える", () => {
  test("返事の失敗は、後の返事が成功すると消える。控えは書き換えないので、立て直しても同じ", async () => {
    const world: World = { log: events(ask(), replied("error"), ask(), replied("usage_limit")), running: false };
    const subject = setup(world);
    expect(await kinds(subject)).toEqual(["failed"]);
    world.log.push(...events(ask(), replied()));
    const kept = structuredClone(world.log);
    expect(await kinds(subject)).toEqual(["review"]);
    expect(await kinds(subject.restart())).toEqual(["review"]);
    expect(world.log).toEqual(kept);
  });

  test("成功の後にまた失敗すると、新しい失敗だけを出す", async () => {
    const world: World = { log: events(ask(), replied("error"), ask(), replied(), ask(), replied("error")), running: false };
    const item = (await setup(world).look()).find((candidate) => candidate.kind === "failed");
    expect(item?.since).toBe(world.log.at(-1)!.at);
    expect(item?.text).not.toContain("ほか");
  });

  test("持ち主が止めた返事は、成功ではないので、前の失敗を消さない", async () => {
    const world: World = { log: events(ask(), replied("error"), ask(), replied("aborted")), running: false };
    expect(await kinds(setup(world))).toEqual(["failed"]);
  });

  test("失敗より前の時刻の成功が後から控えに届いても、消えない", async () => {
    const [success, failure] = events(replied(), replied("error"));
    const world: World = { log: [failure!, success!], running: false };
    expect(await kinds(setup(world))).toContain("failed");
  });

  test("成功した返事と同じ時刻に足された失敗は、消えない", async () => {
    const [success, failure] = events(replied(), replied("error"));
    const world: World = { log: [success!, { ...failure!, at: success!.at }], running: false };
    expect(await kinds(setup(world))).toContain("failed");
  });

  test("知らせで始まった返事の成功でも、前の返事の失敗は消える", async () => {
    const world: World = { log: events(ask(), started("j"), replied("error"), finished("j"), { kind: "notices", jobIds: ["j"] }, replied()), running: false };
    expect(await kinds(setup(world))).toEqual(["review"]);
  });

  test("持ち主が止めた返事は、失敗に数えない", async () => {
    expect(await kinds(setup({ log: events(ask(), replied("aborted")), running: false }))).toEqual([]);
  });

  test("返事の成功では、bot の失敗は消えない", async () => {
    const world: World = { log: events(started("j"), finished("j", "error"), replied("error"), ask(), replied()), running: false };
    const item = (await setup(world).look()).find((candidate) => candidate.kind === "failed");
    expect(item?.jobId).toBe("j");
    expect(item?.text).not.toContain("ほか");
  });

  test("失敗した bot は、続きが動き出すと消え、また失敗すると出る", async () => {
    const world: World = { log: events(started("j"), finished("j", "error")), running: false };
    const subject = setup(world);
    expect(await kinds(subject)).toEqual(["failed"]);
    world.log.push(...events({ kind: "job_resumed", jobId: "j" }));
    world.running = true;
    world.live = ["j"];
    expect(await kinds(subject)).toEqual([]);
    expect(await kinds(subject.restart())).toEqual([]);
    world.log.push(...events(finished("j", "aborted")));
    world.live = [];
    expect(await kinds(subject)).toEqual(["failed"]);
  });

  test("下の bot の失敗は、上の bot がそのあと仕事を終えれば出ない", async () => {
    const world: World = { log: events(started("m"), started("w", "m"), finished("w", "error"), finished("m", "error"), { kind: "job_resumed", jobId: "m" }, finished("m")), running: false };
    expect(await kinds(setup(world))).toEqual(["review"]);
  });

  test("対応済みの失敗の続きが、終わりを残さずに止まると、また出る", async () => {
    const world: World = { log: events(started("j"), finished("j", "error")), running: false };
    const subject = setup(world);
    subject.ack("failed");
    world.log.push(...events({ kind: "job_resumed", jobId: "j" }));
    expect(await kinds(subject.restart())).toEqual(["failed"]);
  });

  test("続けて失敗した会話は、新しい失敗の時刻で並ぶ", async () => {
    const world: World = { log: events(ask(), replied("error"), ask(), replied("error")), running: false };
    const [item] = await setup(world).look();
    expect(item?.since).toBe(world.log.at(-1)!.at);
  });
});

const addLog = (main: string, path: string, isError = false) => events(started("j"), ...bash("t", `git -C ${main} worktree add -b fix ${path} origin/main`, "ok", isError), finished("j"), ask());
const bashNow = (command: string, run: () => Promise<unknown>) => async () => {
  const call = new Date().toISOString();
  await run();
  const result = new Date().toISOString();
  const [tool, done] = bash("v", command, "ok");
  return [
    { ...tool!, seq: 2, at: call },
    { ...done!, seq: 3, at: result },
  ] as LogEvent[];
};

describe("コミットが残っている worktree", () => {
  test("ブランチの無い状態のコミットは、片付いたにしない", async () => {
    const { root, path, git, main, commit } = await makeRepo();
    await git(main, "worktree", "add", "--detach", path);
    expect(await checkWorktree(noPulls, path, [root])).toEqual({ state: "resolved" });
    await commit();
    expect(await checkWorktree(noPulls, path, [root])).toMatchObject({ state: "unshipped" });
  });

  test("別のブランチにコミットを残して戻っても、片付いたにしない", async () => {
    const { root, path, git, add, commit } = await makeRepo();
    await add();
    await git(path, "switch", "-c", "other");
    await commit();
    await git(path, "switch", "fix");
    expect(await checkWorktree(noPulls, path, [root])).toMatchObject({ state: "unshipped", why: expect.stringContaining("other") });
  });

  test("ブランチの無い状態のコミットを置いて離れても、片付いたにしない", async () => {
    const { root, path, git, add, commit } = await makeRepo();
    await add();
    await git(path, "switch", "--detach");
    await commit();
    await git(path, "switch", "fix");
    expect(await checkWorktree(noPulls, path, [root])).toMatchObject({ state: "unshipped" });
  });

  for (const observed of [true, false]) {
    test(`コミットを残して消した worktree は残り、PR がマージされると消える（消す前に見た: ${observed}）`, async () => {
      const { root, path, git, main, add, commit } = await makeRepo();
      await add();
      await commit();
      const head = await git(path, "rev-parse", "HEAD");
      let pulls: unknown[] = [];
      let now = 0;
      const subject = setup({ log: addLog(main, path), running: false }, { command: answering(() => pulls), roots: [root], now: () => now });
      if (observed) expect(await kinds(subject)).toContain("unshipped");
      await git(main, "worktree", "remove", path);
      now += 120_000;
      expect(await kinds(subject)).toContain("unshipped");
      expect(await kinds(subject.restart())).toContain("unshipped");
      pulls = [{ url: PR, state: "MERGED", headRefOid: head }];
      now += 120_000;
      expect(await kinds(subject)).not.toContain("unshipped");
    });
  }

  test("見た後に、worktree もブランチも消しても残る", async () => {
    const { root, path, git, main, add, commit } = await makeRepo();
    await add();
    await commit();
    let now = 0;
    const subject = setup({ log: addLog(main, path), running: false }, { command: noPulls, roots: [root], now: () => now });
    expect(await kinds(subject)).toContain("unshipped");
    await git(main, "worktree", "remove", path);
    await git(main, "branch", "-D", "fix");
    now += 120_000;
    expect(await kinds(subject)).toContain("unshipped");
    subject.ack("unshipped");
    now += 120_000;
    expect(await kinds(subject.restart())).not.toContain("unshipped");
  });
});

describe("作業中の worktree", () => {
  test("作った bot が動いている間だけ出さず、一度終われば、会話が動いていても消えない", async () => {
    const { root, path, main, add } = await makeRepo();
    await add();
    writeFileSync(join(path, "a.txt"), "a");
    const world: World = { log: events(started("j"), ...bash("t", `git -C ${main} worktree add -b fix ${path}`, "ok")), running: true, live: ["j"] };
    const subject = setup(world, { command: noPulls, roots: [root] });
    expect(await kinds(subject)).toEqual([]);
    world.live = ["k"];
    world.log.push(...events(finished("j"), ask(), started("k")));
    expect(await kinds(subject)).toContain("unshipped");
    world.log.push(...events({ kind: "job_resumed", jobId: "j" }));
    world.live = ["j", "k"];
    expect(await kinds(subject.restart())).toContain("unshipped");
    // 別の bot が同じ場所を作ろうとしても、出ていた物は消えない。
    world.log.push(...events(started("m"), { kind: "tool_call", id: "again", name: "Bash", input: { command: `git -C ${main} worktree add ${path} fix` }, jobId: "m" }));
    world.live = ["m"];
    expect(await kinds(subject)).toContain("unshipped");
  });

  test("コミットの残る worktree を対応済みにした後、置き場を消しただけでは、また出ない", async () => {
    const { root, path, git, main, add, commit } = await makeRepo();
    await add();
    await commit();
    let now = 0;
    const subject = setup({ log: addLog(main, path), running: false }, { command: noPulls, roots: [root], now: () => now });
    await subject.look();
    subject.ack("unshipped");
    await git(main, "worktree", "remove", path);
    now += 120_000;
    expect(await kinds(subject)).not.toContain("unshipped");
  });

  test("同じファイルをもう一度直すと、対応済みにした後でもまた出る", async () => {
    const { root, path, main, add } = await makeRepo();
    await add();
    writeFileSync(join(path, "a.txt"), "a");
    let now = 0;
    const subject = setup({ log: addLog(main, path), running: false }, { command: noPulls, roots: [root], now: () => now });
    await subject.look();
    subject.ack("unshipped");
    now += 120_000;
    expect(await kinds(subject)).not.toContain("unshipped");
    writeFileSync(join(path, "a.txt"), "ab");
    now += 120_000;
    expect(await kinds(subject)).toContain("unshipped");
  });

  test("置き場のリポジトリに設定した filter と fsmonitor は、動かさない", async () => {
    const { root, path, git, main, add } = await makeRepo();
    await add();
    writeFileSync(join(path, ".gitattributes"), "*.txt filter=x\n");
    writeFileSync(join(path, "a.txt"), "a");
    await git(path, "add", ".");
    await git(path, "commit", "-m", "a");
    const marker = join(root, "ran");
    for (const key of ["filter.x.clean", "filter.x.smudge", "filter.x.process", "core.fsmonitor"]) await git(main, "config", key, `touch ${marker}; cat`);
    writeFileSync(join(path, "a.txt"), "b");
    await checkWorktree(noPulls, path, [root]);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("後段が失敗したコマンドと、文字列から場所が分からないコマンド", () => {
  test("失敗した結果でも、作った worktree と PR を追う", async () => {
    const { root, path, main, add } = await makeRepo();
    await add();
    writeFileSync(join(path, "a.txt"), "a");
    const log = events(started("j"), ...bash("t", `git -C ${main} worktree add -b fix ${path} && cd ${path} && bun install`, "install failed", true), ...bash("u", "gh pr create -R alice/demo --fill && false", PR, true), finished("j"), ask());
    const items = await setup({ log, running: false }, { command: answering(() => ({ state: "OPEN", headRefOid: "a" }) as never), roots: [root] }).look();
    expect(items.map((item) => item.kind)).toContain("unshipped");
    expect(items.map((item) => item.kind)).toContain("pr");
  });

  for (const [name, written] of [
    ["変数", '"$W"'],
    ["変数の入った .wt", '"$R.wt/fix"'],
    ["相対パス", "../demo.wt/fix"],
  ] as const) {
    test(`${name}で作った worktree を見つけ、片付けると消える`, async () => {
      const { root, path, git, main, add } = await makeRepo();
      const log = await bashNow(`cd ${main} && git worktree add -b fix ${written}`, add)();
      writeFileSync(join(path, "a.txt"), "a");
      let now = 0;
      const subject = setup({ log, running: false }, { command: noPulls, roots: [root], now: () => now });
      const items = await subject.look();
      expect(items.map((item) => [item.kind, item.check])).toEqual([["unshipped", undefined]]);
      await git(main, "worktree", "remove", "--force", path);
      now += 120_000;
      expect(await kinds(subject)).toEqual([]);
      expect(await kinds(subject.restart())).toEqual([]);
    });
  }

  test("変数の入った .wt に作り直しても、片付けた前の回の分は戻らない", async () => {
    const { root, path, git, main, add } = await makeRepo();
    const command = 'git worktree add -B fix "$R.wt/fix"';
    const world: World = { log: await bashNow(command, add)(), running: false };
    let now = 0;
    const subject = setup(world, { command: noPulls, roots: [root], now: () => now });
    await subject.look();
    await git(main, "worktree", "remove", path);
    await Bun.sleep(2100);
    world.log.push(...(await bashNow(command, () => git(main, "worktree", "add", path, "fix"))()).map((event) => ({ ...event, id: "again" }) as LogEvent));
    writeFileSync(join(path, "a.txt"), "a");
    now += 120_000;
    expect((await subject.look()).map((item) => [item.kind, item.check])).toEqual([["unshipped", undefined]]);
  });

  test("確かめられない場所を対応済みにしても、同じ場所にまた作ると出る", async () => {
    const world: World = { log: events(...bash("t", "git worktree add -b x $R.wt/x", "ok")), running: false };
    const subject = setup(world);
    await subject.look();
    subject.ack("unshipped");
    expect(await kinds(subject.restart())).toEqual([]);
    world.log.push(...events(...bash("u", "git worktree add -b x $R.wt/x", "ok")));
    expect(await kinds(subject.restart())).toEqual(["unshipped"]);
  });
});

describe("読めない会話と、サーバーの知らせ", () => {
  test("1つの会話が読めなくても、ほかの対応待ちは出て、読めないことは対応済みにできる", async () => {
    const source: AttentionSource = {
      conversations: () => ["bad", "good"].map((id) => ({ id, title: id, running: false, replying: false, updatedAt: "2026-01-01T00:00:00.000Z" })),
      events: (id) => {
        if (id === "bad") throw new Error("EACCES");
        return { events: events(ask(), replied()), damaged: false };
      },
      isRunning: () => false,
      waiting: () => 0,
    };
    const attention = new Attention(temp(), source, { roots: [] });
    const { items } = attention.state();
    expect(items.map((item) => [item.conversationId, item.kind, item.check])).toEqual([["bad", "failed", "unknown"], ["good", "review", undefined]]);
    attention.ack(items[0]!.key, items[0]!.fingerprint);
    expect(attention.state().items.map((item) => item.conversationId)).toEqual(["good"]);
  });

  test("失敗の行には、理由を添える", async () => {
    const world: World = { log: events({ kind: "run_finished", status: "error", detail: "控えをディスクに書けなかった\n詳細", durationMs: 0 }), running: false };
    expect((await setup(world).look())[0]?.text).toContain("控えをディスクに書けなかった");
  });
});

describe("画面に出る文", () => {
  const failedRun = (detail?: string, status: "error" | "max_turns" = "error"): PersistedBody => ({ kind: "run_finished", status, detail, durationMs: 0 });
  const failedRow = async (...bodies: PersistedBody[]) => (await setup({ log: events(...bodies), running: false }).look())[0];

  test.each([
    [undefined, "CoS の返事がエラーで停止しました"],
    ["", "CoS の返事がエラーで停止しました"],
    ["  \n詳細", "CoS の返事がエラーで停止しました（詳細）"],
    ["HTTP 500\n詳細です", "CoS の返事がエラーで停止しました（HTTP 500）"],
    ["サーバーが停止したので、返事が途中で終わりました", "CoS の返事がエラーで停止しました。サーバーが停止したので、返事が途中で終わりました。"],
    ["ツールの接続（MCP）に失敗したので停止しました: cos（failed）", "CoS の返事がエラーで停止しました。ツールの接続（MCP）に失敗したので停止しました: cos（failed）。"],
    ["モデルが依頼を断りました: I can't help with that.", "CoS の返事がエラーで停止しました。モデルが依頼を断りました: I can't help with that."],
    ["返事の後処理に失敗しました: Error: boom", "CoS の返事がエラーで停止しました。返事の後処理に失敗しました: Error: boom。"],
    ["ターン数の上限（50）に達した", "CoS の返事がエラーで停止しました。ターン数の上限（50）に達した。"],
    [`${"長い理由です。".repeat(30)}`, `CoS の返事がエラーで停止しました。${"長い理由です。".repeat(30).slice(0, 160)}…`],
  ])("失敗の理由 %j", async (detail, shown) => {
    expect((await failedRow(failedRun(detail)))?.text).toBe(shown);
  });

  test.each([
    [{ status: "aborted", interrupted: true, detail: "サーバーが停止したので、返事が途中で終わりました" }, "CoS の返事が中断しました。サーバーが停止したので、返事が途中で終わりました。"],
    [{ status: "max_turns", detail: "ターン数の上限（50）に達しました" }, "CoS の返事がターン数の上限で停止しました。ターン数の上限（50）に達しました。"],
  ] as const)("届く理由 %j", async (run, shown) => {
    expect((await failedRow({ kind: "run_finished", durationMs: 0, ...run }))?.text).toBe(shown);
  });

  test("文の理由で終わる失敗が2件あっても、句点は重ならず、行の同一性は文に依らない", async () => {
    const log = events(failedRun("ディスクに書けません"), failedRun("ターン数の上限（50）に達しました", "max_turns"));
    const [item] = await setup({ log, running: false }).look();
    expect(item?.text).toBe("CoS の返事がターン数の上限で停止しました。ターン数の上限（50）に達しました。ほか1件");
    expect([item?.key.startsWith("failed:"), item?.fingerprint]).toEqual([true, log[1]!.at]);
  });

  test("未コミットと未 push の理由を、文にして並べる", async () => {
    const { root, path, git, add, commit } = await makeRepo();
    await add();
    let pulls: unknown[] = [];
    const why = async () => {
      const found = await checkWorktree(answering(() => pulls), path, [root]);
      return "why" in found ? found.why : found.state;
    };
    writeFileSync(join(path, "a.txt"), "a");
    expect(await why()).toBe("fix にコミットしていない変更が1件あります");
    await commit();
    expect(await why()).toBe("fix に PR の無いコミットが1件あります。コミットしていない変更が1件あります");
    const head = await git(path, "rev-parse", "HEAD");
    pulls = [{ url: PR, state: "OPEN", headRefOid: head }];
    expect(await why()).toBe("fix の PR に入っていない、コミットしていない変更が1件あります");
    await commit();
    rmSync(join(path, "a.txt"));
    pulls = [{ url: PR, state: "OPEN", headRefOid: "0".repeat(40) }];
    expect(await why()).toBe("fix に push していないコミットがあります");
  }, 20_000);

  test("ブランチの無い状態は、開いた PR があってもブランチの無い状態と出す", async () => {
    const { root, path, git, main, commit } = await makeRepo();
    await git(main, "worktree", "add", "--detach", path);
    await commit();
    let pulls: unknown[] = [];
    const why = async () => {
      const found = await checkWorktree(answering(() => pulls), path, [root]);
      return "why" in found ? found.why : found.state;
    };
    expect(await why()).toBe("ブランチの無い状態で、PR の無いコミットが1件あります");
    const head = await git(path, "rev-parse", "HEAD");
    await git(main, "update-ref", "refs/remotes/origin/topic", head);
    pulls = [{ url: PR, state: "OPEN", headRefOid: head }];
    writeFileSync(join(path, "a.txt"), "a");
    expect(await why()).toBe("ブランチの無い状態で、コミットしていない変更が1件あります");
  });

  test("確認できない理由に、Error: を付けない", async () => {
    expect(await checkPr(gh("fail"), PR)).toEqual({ state: "unknown", why: "gh が失敗しました: HTTP 502" });
    const { root, path, add } = await makeRepo();
    await add();
    writeFileSync(join(path, "a.txt"), "a");
    const found = await checkWorktree(async (cmd) => (cmd.includes("rev-parse") ? { code: 1, stdout: "", stderr: "fatal: x" } : runCommand(cmd)), path, [root]);
    expect(found).toMatchObject({ state: "unknown", why: "git が失敗しました: fatal: x" });
  });
});

describe("GitHub の上限で読まなかった回", () => {
  const RESET = 3600_000;
  type Limit = "none" | "403" | "999";

  // 403 は上限の超過。999 はどの返事も成功で、残りだけが予備を下回る。
  function github(pulls: () => unknown[] = () => []) {
    const world = { limit: "none" as Limit, sent: 0 };
    const command: Command = async (cmd) => {
      if (cmd[0] !== "gh") return runCommand(cmd);
      world.sent++;
      if (world.limit === "403") return { code: 1, stdout: `HTTP/2.0 403 X\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: ${RESET / 1000}\r\n\r\n`, stderr: "gh: HTTP 403" };
      const answer = await gh(pulls())(cmd);
      if (world.limit === "none") return answer;
      return { ...answer, stdout: answer.stdout.replace("200 OK\n", `200 OK\nX-Ratelimit-Remaining: 999\r\nX-Ratelimit-Reset: ${RESET / 1000}\r\n`) };
    };
    return { world, command };
  }

  async function watching(pulls?: () => unknown[]) {
    const repo = await makeRepo();
    await repo.add();
    const hub = github(pulls);
    const clock = { now: 0 };
    const subject = setup({ log: addLog(repo.main, repo.path), running: false }, { command: hub.command, roots: [repo.root], now: () => clock.now });
    const later = () => {
      clock.now += 120_000;
      return subject.look();
    };
    const closed = () => JSON.parse(readFileSync(join(subject.home, "attention.json"), "utf8")).tracked[repo.path].closed;
    return { ...repo, ...hub, clock, subject, later, closed };
  }

  for (const limit of ["403", "999"] as const) {
    test(`片付いた後のコミットは、上限中に置き場を消しても隠れず、解けた後に確かめ直す（${limit}）`, async () => {
      const { path, commit, world, clock, later, closed } = await watching();
      expect(await later()).toEqual([]);
      world.limit = limit;
      await commit();
      expect(await later()).toMatchObject([{ kind: "unshipped", check: "unknown" }]);
      const sent = world.sent;
      rmSync(path, { recursive: true });
      expect(await later()).toMatchObject([{ kind: "unshipped", check: "unknown" }]);
      expect(await later()).toMatchObject([{ kind: "unshipped", check: "unknown" }]);
      expect(closed()).toBeUndefined();
      expect(world.sent).toBe(sent);
      world.limit = "none";
      clock.now = RESET;
      expect((await later())[0]?.text).toContain("PR の無いコミットが1件");
    });
  }

  test("PR に入っていた worktree の新しいブランチのコミットは、PR の側に任せたままにしない", async () => {
    let head = "";
    const { path, git, commit, world, later } = await watching(() => [{ url: PR, state: "OPEN", headRefOid: head }]);
    await commit();
    head = await git(path, "rev-parse", "HEAD");
    await later();
    expect((await later()).map((item) => item.kind)).toEqual(["pr"]);
    world.limit = "403";
    await git(path, "checkout", "-b", "next");
    await commit();
    expect(await later()).toContainEqual(expect.objectContaining({ kind: "unshipped", check: "unknown" }));
  });

  test("対応済みの worktree は、上限中にコミットが増えるとまた出る", async () => {
    const { path, git, commit, world, subject, later } = await watching();
    await commit();
    await later();
    subject.ack("unshipped");
    expect(await later()).toEqual([]);
    world.limit = "403";
    await git(path, "checkout", "-b", "next");
    await commit();
    expect((await later()).map((item) => item.kind)).toEqual(["unshipped"]);
  });

  test("マージの後に積んだコミットは、手元の PR の内容で答える間も、片付いたにしない", async () => {
    let head = "";
    const { path, git, commit, world, later } = await watching(() => [{ url: PR, state: "MERGED", headRefOid: head }]);
    await commit();
    head = await git(path, "rev-parse", "HEAD");
    await later();
    expect(await later()).toEqual([]);
    world.limit = "403";
    await commit();
    expect((await later())[0]?.text).toContain("PR の無いコミット");
  });

  test("閉じた PR は、上限中に読まなかったら、解けた後すぐ確かめ直す", async () => {
    let now = 0;
    let state = "CLOSED";
    const hub = github(() => [{ url: PR, state, headRefOid: "a" }]);
    const log = events(ask(), ...bash("t", "gh pr create -R alice/demo --title x --body-file b", PR), replied());
    const first = setup({ log, running: false }, { command: hub.command, now: () => now });
    expect(await kinds(first)).not.toContain("pr");
    const subject = first.restart();
    hub.world.limit = "403";
    state = "OPEN";
    now = RESET - 30_000;
    expect(await kinds(subject)).not.toContain("pr");
    hub.world.limit = "none";
    now = RESET + 30_000;
    expect(await kinds(subject)).toContain("pr");
  });
});
