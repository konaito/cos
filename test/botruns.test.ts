import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Policy } from "../src/server/access.ts";
import { readMemory } from "../src/server/agents.ts";
import { BotRuns } from "../src/server/botruns.ts";
import { Claims } from "../src/server/claims.ts";
import { denyDevWorker } from "../src/server/devguard.ts";
import { isProtected } from "../src/server/guard.ts";
import { guardMemory } from "../src/server/memory.ts";
import { InProcessBots, type Parallel } from "../src/server/parallel.ts";
import { Slots } from "../src/server/slots.ts";
import { defaults, define, signal, type HookOutput } from "./support.ts";

const root = mkdtempSync(join(tmpdir(), "cos-botruns-"));
afterAll(() => {
  Bun.spawnSync(["rm", "-rf", root]);
});

let count = 0;
function setup() {
  const base = join(root, String(++count));
  const space = join(base, "home", "space");
  const places = { home: join(base, "home"), projectsDir: join(base, "projects"), agentsRoot: join(base, "projects", "cos") };
  mkdirSync(places.projectsDir, { recursive: true });
  const policy = new Policy([...defaults, define("writer", "tools: Bash, Read, Write, Edit\nmemory: project\ncos-access: write")], {}, space);
  const memoryDir = policy.of("writer").memoryDir!;
  mkdirSync(memoryDir, { recursive: true });
  const memory = join(memoryDir, "MEMORY.md");
  const mine = (id: string) => join(memoryDir, ".running", id, "mine", "MEMORY.md");
  return { base, space, places, policy, memoryDir, memory, mine, runs: new BotRuns(places) };
}

describe("記憶のまとめ", () => {
  test("別プロセスの5体が同時に自分の写しを書き、全部残る", async () => {
    const { runs, policy, memory, mine } = setup();
    writeFileSync(memory, "- 前の行\n");
    const ids = Array.from({ length: 5 }, (_, i) => `p${i}`);
    for (const id of ids) runs.begin({ id, bot: "writer" }, policy);
    await Promise.all(ids.map(async (id) => {
      await Bun.spawn(["sh", "-c", 'text=$(cat "$0"); sleep 0.05; printf "%s\\n- %s\\n" "$text" "$1" > "$0"', mine(id), id]).exited;
      await runs.end(id);
    }));
    expect(readFileSync(memory, "utf8").trim().split("\n").sort()).toEqual(["- p0", "- p1", "- p2", "- p3", "- p4", "- 前の行"]);
  });

  test("1体が消した行は消え、その間にほかの1体が足した行は残る", async () => {
    const { runs, policy, memory, mine } = setup();
    writeFileSync(memory, "- 古い\n- a\n- b\n- c\n- d\n");
    for (const id of ["x", "y"]) runs.begin({ id, bot: "writer" }, policy);
    writeFileSync(mine("x"), "- a\n- b\n- c\n- d\n");
    writeFileSync(mine("y"), "- 古い\n- a\n- b\n- c\n- d\n- y の行");
    await runs.end("y");
    await runs.end("x");
    await runs.end("x");
    expect(readFileSync(memory, "utf8")).toBe("- a\n- b\n- c\n- d\n- y の行\n");
  });

  test("記憶がまだ無くても、同時に作った分と話題ごとのファイルが残り、写しは消える", async () => {
    const { runs, policy, memory, memoryDir, mine } = setup();
    for (const id of ["x", "y"]) runs.begin({ id, bot: "writer" }, policy);
    for (const id of ["x", "y"]) {
      writeFileSync(mine(id), `- ${id}\n`);
      writeFileSync(join(mine(id), "..", `${id}.md`), id);
    }
    expect(readMemory(memoryDir)).toEqual([]);
    await Promise.all(["x", "y"].map((id) => runs.end(id)));
    expect(readFileSync(memory, "utf8").trim().split("\n").sort()).toEqual(["- x", "- y"]);
    expect(readMemory(memoryDir).map(({ file }) => file)).toEqual(["MEMORY.md", "x.md", "y.md"]);
    expect(readdirSync(join(memoryDir, ".running"))).toEqual([]);
  });

  test("サーバーが落ちて残った写しは、次に立てたときにまとめる。まだ動いている bot の分は触らない", async () => {
    const { runs, places, policy, memory, mine } = setup();
    for (const id of ["dead", "live"]) {
      runs.begin({ id, bot: "writer" }, policy);
      writeFileSync(mine(id), `- ${id}\n`);
    }
    await new BotRuns(places).recover(policy, new Set(["live"]));
    expect(readFileSync(memory, "utf8")).toBe("- dead\n");
    expect(existsSync(mine("live"))).toBe(true);
  });

  test("ID に / や .. があれば始めない", () => {
    const { runs, policy } = setup();
    for (const id of ["../x", "a/b", ""]) expect(() => runs.begin({ id, bot: "writer" }, policy)).toThrow();
  });
});

describe("記憶の柵", () => {
  const { policy, space, memory, mine } = setup();
  const denied = async (bot: string, id: string | undefined, tool_name: string, tool_input: object, self?: string) => {
    const input = { hook_event_name: "PreToolUse", agent_type: bot, agent_id: id, tool_name, tool_input, cwd: space };
    return ((await guardMemory(policy, space, self)(input as never, undefined, signal)) as HookOutput).hookSpecificOutput?.permissionDecision === "deny";
  };

  test("書けるのは自分の写しだけ", async () => {
    expect(await denied("writer", "a", "Write", { file_path: mine("a") })).toBe(false);
    expect(await denied("writer", undefined, "Write", { file_path: mine("a") }, "a")).toBe(false);
    expect(await denied("writer", "a", "Write", { file_path: mine("b") })).toBe(true);
    expect(await denied("writer", "a", "Edit", { file_path: memory })).toBe(true);
    expect(await denied("writer", "a", "Edit", { file_path: ".claude/agent-memory/writer/MEMORY.md" })).toBe(true);
    expect(await denied("writer", undefined, "Edit", { file_path: mine("a") })).toBe(true);
    expect(await denied("implementer", "a", "Write", { file_path: memory })).toBe(true);
    expect(await denied("writer", "a", "Write", { file_path: join(space, "work", "writer", "a", "x.md") })).toBe(false);
  });

  test("Bash は、元の記憶を読めるが書けない", async () => {
    expect(await denied("writer", "a", "Bash", { command: `cat ${memory}` })).toBe(false);
    expect(await denied("writer", "a", "Bash", { command: `echo x >> ${memory}` })).toBe(true);
    expect(await denied("writer", "a", "Bash", { command: `echo x >> ${mine("a")}` })).toBe(false);
    expect(await denied("writer", "a", "Bash", { command: "git status" })).toBe(false);
  });
});

describe("検証の worktree", () => {
  const { policy, places, space } = setup();
  const repo = join(places.projectsDir, "app");
  const denied = async (bot: string, command: string, id: string | undefined = "v1", self?: string) => {
    const input = { hook_event_name: "PreToolUse", agent_type: bot, agent_id: id, tool_name: "Bash", tool_input: { command }, cwd: space };
    return ((await denyDevWorker(policy, space, places.projectsDir, self)(input as never, undefined, signal)) as HookOutput).hookSpecificOutput?.permissionDecision === "deny";
  };

  test.each([
    `git -C ${repo} worktree add --detach ${repo}.wt/verify-7 abc123`,
    `git -C ${repo} worktree add --detach ${repo}.wt/verify-7-v2 abc123`,
    `git -C ${repo} worktree add --detach ${repo}.wt/fix abc123`,
    `git -C ${repo} worktree add -b x ${repo}.wt/verify-7-v1 abc123`,
    `git -C ${repo} worktree add --detach "$WT" abc123`,
    `git -C ${repo} worktree add --detach /elsewhere/verify-7-v1 abc123`,
    `git -C ${repo} worktree remove ${repo}.wt/verify-7-v1`,
  ])("verifier では止まる: %s", async (command) => {
    expect(await denied("verifier", command)).toBe(true);
  });

  test("自分の ID の付いた名前だけが通り、implementer の形は変わらない", async () => {
    const command = `git -C ${repo} worktree add --detach ${repo}.wt/verify-7-v1 abc123`;
    expect(await denied("verifier", command)).toBe(false);
    expect(await denied("verifier", command, undefined, "v1")).toBe(false);
    expect(await denied("implementer", `git -C ${repo} worktree add -b 3-fix ${repo}.wt/fix origin/main`)).toBe(false);
    expect(await denied("implementer", `git -C ${repo} worktree remove ${repo}.wt/verify-7-v1`)).toBe(true);
  });

  test("サーバーが消すのは、その bot の名前の付いた worktree だけ。落ちた後の分も次に立てたときに消す", async () => {
    const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]).exitCode;
    mkdirSync(repo);
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "x");
    for (const name of ["verify-7-v1", "verify-7-v11", "verify-8-other", "fix"]) expect(git("worktree", "add", "-q", "--detach", `${repo}.wt/${name}`)).toBe(0);
    new BotRuns(places).begin({ id: "v1", bot: "verifier" }, policy);
    await new BotRuns(places).recover(policy);
    expect(readdirSync(`${repo}.wt`).sort()).toEqual(["fix", "verify-7-v11", "verify-8-other"]);
    expect(readdirSync(join(places.home, "running"))).toEqual([]);
  });

  test("消す相手を決める控えに、bot は書けない", () => {
    expect(isProtected(join(places.home, "running", "x"), { ...places, space, settingsFile: join(places.home, "config.json") })).toBe(true);
  });
});

describe("担当の引き継ぎ", () => {
  test("持っている bot が終わると、同じ1通の次の bot は取れる。別の1通は、外した後に取れる", async () => {
    const board = new Map();
    const make = (id: string) => new Claims(id, async () => ({ code: 0, text: "取った" }), () => {}, [], 0, board);
    const [one, other] = [make("cos:c-1:t"), make("cos:c-2:t")];
    const codes: number[] = [];
    codes.push((await one.claim("alice/x", 3, "i1")).code, (await one.claim("alice/x", 3, "i1")).code, (await one.claim("alice/x", 3, "i2")).code);
    one.botEnded("i1");
    codes.push((await one.claim("alice/x", 3, "i2")).code, (await one.claim("alice/x", 3, "i3")).code, (await other.claim("Alice/X", 3, "i4")).code);
    await one.releaseAll();
    codes.push((await other.claim("alice/x", 3, "i4")).code);
    expect(codes).toEqual([0, 0, 2, 0, 2, 2, 0]);
  });

  test("台帳が断った issue は、サーバーの中でも持ったままにしない", async () => {
    const board = new Map();
    const claims = new Claims("cos:c-1:t", async () => ({ code: 2, text: "いる" }), () => {}, [], 0, board);
    expect((await claims.claim("alice/x", 3, "i1")).code).toBe(2);
    expect(board.size).toBe(0);
  });
});

describe("query() の中の bot の順番待ち", () => {
  const { places, policy } = setup();
  const make = () => {
    const parallel: Parallel = { slots: new Slots(2), runs: new BotRuns(places), board: new Map() };
    const bots = new InProcessBots(parallel, policy);
    const call = (id: string, subagent_type: string) => ({ hook_event_name: "PreToolUse", tool_name: "Agent", tool_use_id: id, agent_type: "cos", tool_input: { subagent_type }, cwd: "/" });
    return { parallel, bots, wait: (id: string, bot = "researcher") => bots.wait(call(id, bot) as never, id, signal), free: (id: string, event = "PostToolUse") => bots.free({ ...call(id, "researcher"), hook_event_name: event } as never, id, signal) };
  };

  test("3体めは、前の1体が終わるか失敗するまで待つ", async () => {
    const { parallel, wait, free } = make();
    await Promise.all([wait("t1"), wait("t2")]);
    const third = wait("t3");
    await Bun.sleep(5);
    expect(parallel.slots.state).toEqual({ limit: 2, running: 2, waiting: 1 });
    await free("t1", "PostToolUseFailure");
    expect(await third).toEqual({});
  });

  // ターンの上限で止まった bot では SubagentStop が来ず、Agent の結果だけが届く（2026-12-28、2.1.358）。
  test("ターンの上限で止まった bot の担当も、次の bot が引き継げる", async () => {
    const claims = new Claims("cos:c-1:t", async () => ({ code: 0, text: "取った" }), () => {}, [], 0);
    const bots = new InProcessBots({ slots: new Slots(2), runs: new BotRuns(places), board: new Map() }, policy, claims);
    bots.begin("i1", "implementer");
    await claims.claim("alice/x", 3, "i1");
    await bots.free({ hook_event_name: "PostToolUse", tool_name: "Agent", tool_use_id: "t1", tool_response: { status: "completed", agentId: "i1" } } as never, "t1", signal);
    expect((await claims.claim("alice/x", 3, "i2")).code).toBe(0);
  });

  test("止める呼び出しには空きを渡さない", async () => {
    const { parallel, wait } = make();
    expect(((await wait("t1", "implementer")) as HookOutput).hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(parallel.slots.state.running).toBe(0);
  });

  test("途中で止めた1通は、取った空きも待ちも全部返す", async () => {
    const { parallel, bots, wait } = make();
    await Promise.all([wait("t1"), wait("t2")]);
    const third = wait("t3").catch((error) => String(error));
    await Bun.sleep(5);
    await bots.close();
    expect(await third).toContain("終わっている");
    expect(parallel.slots.state).toEqual({ limit: 2, running: 0, waiting: 0 });
  });
});
