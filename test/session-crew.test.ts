import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnRequest, TurnResult } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { Crew, type CrewState } from "../src/server/crew.ts";
import { Ledger } from "../src/server/ledger.ts";
import type { Letter } from "../src/server/mail.ts";
import { QUIET_MS, replaySession } from "../src/server/replay.ts";
import { Book, SESSION } from "./transcript-fixture.ts";
import { EventLogs } from "../src/server/events.ts";
import { floorOf } from "../src/server/floor.ts";
import { copyDefaults } from "../src/server/agents.ts";
import { addBot } from "../src/server/botmaker.ts";
import type { LogEvent, PersistedBody } from "../src/shared/protocol.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

type Script = (request: TurnRequest, start: (prompt: string) => Promise<void>) => Promise<Partial<TurnResult> | void>;

function setup(script: Script, home?: string) {
  const root = home ?? mkdtempSync(join(tmpdir(), "cos-session-"));
  if (!home) roots.push(root);
  const config: Config = { ...loadConfig({ home: root, space: join(root, "space"), settingsFile: join(root, "config.json"), agentsRoot: join(import.meta.dir, "..") }), camHome: undefined, tracker: undefined, bashGuard: undefined };
  const turn = async (_config: Config, request: TurnRequest): Promise<TurnResult> => {
    const tools = (request.desk?.instance as unknown as { _registeredTools: Record<string, { handler: (input: object, extra: object) => Promise<unknown> }> } | undefined)?._registeredTools;
    const start = async (prompt: string) => void (await tools!.start_bot!.handler({ bot: "researcher", title: prompt, prompt }, {}));
    const out = await script(request, start);
    return { status: "done", text: "", sessionId: "s", durationMs: 1, rounds: 1, made: [], unread: [] as Letter[], ...out };
  };
  const ports = { turn, link: async () => ({ state: "none" as const }) };
  const manager = new ConversationManager(config, new EventLogs(), ports);
  return { config, manager, ports, root };
}

const textsOf = (request: TurnRequest) => request.letters.map((item) => item.text);
type Answer = { content: { text: string }[]; isError?: boolean };
type Tools = Record<"start_bot" | "tell_bot" | "list_bots" | "stop_bot", { handler: (input: object, extra: object) => Promise<Answer> }>;
const toolsOf = (request: TurnRequest) => (request.desk!.instance as unknown as { _registeredTools: Tools })._registeredTools;
const call = async (tools: Tools, name: keyof Tools, input: object = {}) => {
  const { content, isError } = await tools[name].handler(input, {});
  return { text: content[0]!.text, isError: isError === true };
};
const of = <K extends LogEvent["kind"]>(events: LogEvent[], kind: K) => events.filter((event): event is Extract<LogEvent, { kind: K }> => event.kind === kind);

describe("読まれずに終わった文", () => {
  test("待たせることを記録に残し、サーバーを立て直しても次の1通と一緒に渡す", async () => {
    const first = setup(async (request) => ({ status: "usage_limit", unread: request.letters }));
    const { id } = first.manager.create();
    first.manager.send(id, "1通め");
    await first.manager.settled(id);
    expect(of(first.manager.log(id).read(), "run_finished")[0]).toMatchObject({ held: true, carried: [{ text: "1通め" }] });

    const seen: string[][] = [];
    const second = setup(async (request) => void seen.push(textsOf(request)), first.root);
    await second.manager.recover();
    await second.manager.settled(id);
    expect(seen).toEqual([]);
    second.manager.send(id, "2通め");
    await second.manager.settled(id);
    expect(seen).toEqual([["1通め", "2通め"]]);
  });

  test("引き継いだ文は、何回止まっても残り、自動では始めず、後の文と一緒に渡す", async () => {
    const hung = Promise.withResolvers<void>();
    let count = 0;
    const first = setup(async (request) => {
      if (count++ === 0) return { status: "usage_limit", unread: request.letters };
      await hung.promise;
    });
    const { id } = first.manager.create();
    first.manager.send(id, "1通め");
    await first.manager.settled(id);
    first.manager.send(id, "2通め");

    const seen: string[][] = [];
    const restart = async () => {
      const next = setup(async (request) => void seen.push(textsOf(request)), first.root);
      await next.manager.recover();
      await next.manager.settled(id);
      return next;
    };
    const second = await restart();
    expect(seen).toEqual([]);
    // 控えを失って、会話の JSON から作り直しても残る。
    rmSync(join(second.config.home, "conversations", `${id}.jsonl`));
    expect(of(second.manager.log(id).read(), "run_finished").at(-1)).toMatchObject({ interrupted: true, held: true });
    const third = await restart();
    expect(seen).toEqual([]);
    third.manager.send(id, "3通め");
    await third.manager.settled(id);
    expect(seen).toEqual([["1通め", "2通め", "3通め"]]);
    hung.resolve();
    await first.manager.settled(id);
  });

  test("途中で足した文を渡し直した返事も止まったら、次は自動で始めずに残す", () => {
    const bodies: PersistedBody[] = [
      { kind: "user", text: "始まり" },
      { kind: "user", text: "足した", during: true },
      { kind: "run_finished", status: "aborted", interrupted: true, durationMs: 0 },
      { kind: "notices", jobIds: [] },
      { kind: "run_finished", status: "aborted", interrupted: true, durationMs: 0 },
    ];
    const ledger = new Ledger(bodies.map((body, seq) => ({ ...body, seq: seq + 1, at: "2026-12-28T00:00:00.000Z" }) as LogEvent));
    expect(ledger.again).toEqual([]);
    expect(ledger.left.map((said) => said.text)).toEqual(["足した"]);
  });

  test("控えを作り直しても、待たせた印と読まれずに残った文は残る", async () => {
    const first = setup(async (request) => ({ status: "usage_limit", unread: request.letters }));
    const { id } = first.manager.create();
    first.manager.send(id, "1通め");
    await first.manager.settled(id);
    rmSync(join(first.config.home, "conversations", `${id}.jsonl`));

    const seen: string[][] = [];
    const second = setup(async (request) => void seen.push(textsOf(request)), first.root);
    await second.manager.recover();
    expect(of(second.manager.log(id).read(), "run_finished").at(-1)).toMatchObject({ held: true, carried: [{ text: "1通め" }] });
    second.manager.send(id, "2通め");
    await second.manager.settled(id);
    expect(seen).toEqual([["1通め", "2通め"]]);
  });

  test("ターミナルで続けた分を足してから立て直しても、残った文を渡す", async () => {
    const seen: string[][] = [];
    let limited = true;
    const { config, ports } = setup(async (request) => {
      if (limited) return { status: "usage_limit", unread: request.letters };
      seen.push(textsOf(request));
    });
    let state: CrewState = {};
    const log = new EventLogs().open(join(config.home, "adopted.jsonl"));
    const open = () => new Crew("c", config, { ...ports, log, load: () => state, save: (patch) => void (state = { ...state, ...patch }) });
    const first = open();
    first.send("1通め", "m1");
    await first.settled();
    limited = false;

    const terminal = new Book(new Date().toISOString(), "cli").user("ターミナルから").say("ターミナルへの返事");
    first.adopt(replaySession({ sessionId: SESSION, entries: terminal.entries, subagents: [] }, { terminalOnly: true, now: Date.now() + QUIET_MS }).events);
    const second = open();
    second.recover();
    second.send("2通め", "m2");
    await second.settled();
    expect(seen).toEqual([["1通め", "2通め"]]);
  });

  test("ターミナルの続きだけが後から足されても、残った文を消さない", () => {
    const bodies: PersistedBody[] = [
      { kind: "run_finished", status: "usage_limit", carried: [{ text: "残り" }], durationMs: 1 },
      { kind: "run_started", profile: "端末", sessionId: "s", agents: [] },
      { kind: "run_finished", status: "done", durationMs: 1 },
    ];
    const ledger = new Ledger(bodies.map((body, seq) => ({ ...body, seq: seq + 1, at: "2026-12-28T00:00:00.000Z" }) as LogEvent));
    expect(ledger.left).toEqual([{ text: "残り" }]);
  });

  test.each(["usage_limit", "error"] as const)("知らせの返事が %s で読まれなければ、知らせも待たせ、立て直した後の1通と一緒に渡す", async (status) => {
    const first = setup(async (request, start) => {
      if (request.bot === "researcher") return { text: "調べた" };
      if (textsOf(request).includes("頼む")) return void (await start("調べる"));
      return { status, unread: request.letters };
    });
    const { id } = first.manager.create();
    first.manager.send(id, "頼む");
    await first.manager.settled(id);
    expect(of(first.manager.log(id).read(), "run_finished").at(-1)).toMatchObject({ status, held: true });

    const seen: string[][] = [];
    const second = setup(async (request) => void seen.push(textsOf(request)), first.root);
    await second.manager.recover();
    second.manager.send(id, "2通め");
    await second.manager.settled(id);
    expect(seen).toHaveLength(1);
    expect(seen[0]![0]).toContain("調べた");
    expect(seen[0]!.at(-1)).toBe("2通め");
  });

  test("引き継いだ文を渡している途中で止まったら、引き継いだ文、始まりの文、途中で足した文の順に残す", () => {
    const bodies: PersistedBody[] = [
      { kind: "run_finished", status: "usage_limit", carried: [{ text: "引き継ぎ" }], durationMs: 1 },
      { kind: "user", text: "始まり" },
      { kind: "user", text: "足した", during: true },
      { kind: "run_finished", status: "aborted", interrupted: true, durationMs: 0 },
    ];
    const ledger = new Ledger(bodies.map((body, seq) => ({ ...body, seq: seq + 1, at: "2026-12-28T00:00:00.000Z" }) as LogEvent));
    expect(ledger.again).toEqual([]);
    expect(ledger.left.map((said) => said.text)).toEqual(["引き継ぎ", "始まり", "足した"]);
  });

  test("止まった bot に届いていない追加の指示は、数えて知らせる", async () => {
    const { manager } = setup(async (request, start) => {
      if (request.bot === "researcher") return { status: "error", detail: "落ちた", unread: request.letters };
      if (textsOf(request).includes("頼む")) await start("調べる");
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    expect(of(manager.log(id).read(), "job_finished")[0]!.reply).toContain("届いていないメッセージが1件");
  });
});

describe("bot の始まりと終わりの失敗", () => {
  const diskFull = () => {
    throw new Error("disk full");
  };

  test.each([
    ["後片付け（記憶と worktree）", "後片付けに失敗しました", "researcher"],
    ["担当の解除", "issue の担当の解除に失敗しました", "researcher"],
    ["合格の記録", "合格の記録の保存に失敗しました", "verifier"],
  ])("%sが失敗しても、bot は終わって知らせが届く", async (what, words, bot) => {
    // CoS はワーカーを直に立てられないので、verifier はマネージャーが立てる。
    const first = bot === "verifier" ? "dev-manager" : bot;
    const { manager, config } = setup(async (request) => {
      if (request.bot === bot) {
        if (what === "担当の解除") request.claims!.botEnded = diskFull;
        return { text: "調べた" };
      }
      if (request.bot === "dev-manager") return void (textsOf(request).includes("調べる") && (await call(toolsOf(request), "start_bot", { bot, title: "検証", prompt: "検証" })));
      if (textsOf(request).includes("頼む")) await call(toolsOf(request), "start_bot", { bot: first, title: "調べる", prompt: "調べる" });
    });
    if (what === "後片付け（記憶と worktree）") floorOf(config).runs.end = async () => diskFull();
    if (what === "合格の記録") floorOf(config).approvals.record = diskFull;
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    const runs = of(manager.log(id).read(), "job_finished").filter((job) => job.botId === bot);
    expect(runs).toHaveLength(1);
    const [finished] = runs;
    expect(finished).toMatchObject({ status: "done" });
    expect(finished!.reply).toContain(words);
    expect(finished!.reply).toContain("disk full");
    expect(of(manager.log(id).read(), "notices").length).toBeGreaterThan(0);
  });

  test("設定を読めず始められない bot は、動いているままにしない", async () => {
    const { manager, config } = setup(async (request, start) => {
      if (!textsOf(request).includes("頼む")) return;
      writeFileSync(config.settingsFile, "{");
      await start("調べる");
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    const [finished] = of(manager.log(id).read(), "job_finished");
    expect(finished).toMatchObject({ status: "error" });
    expect(finished!.reply).toContain("起動できませんでした");
  });

  const breakSettings = (config: Config) => writeFileSync(config.settingsFile, "{");
  const mendSettings = (config: Config) => rmSync(config.settingsFile, { force: true });
  // bot の番が終わって、後片付けをしている間に1回だけ割り込む。
  const whileTidying = (config: Config, run: (jobId: string) => Promise<void>) => {
    const { runs } = floorOf(config);
    const end = runs.end.bind(runs);
    let done = false;
    runs.end = async (jobId) => {
      if (!done) {
        done = true;
        await run(jobId);
      }
      await end(jobId);
    };
  };

  test("マネージャーが下の bot を始められないときは、start_bot と tell_bot が失敗を返す", async () => {
    const answers: { text: string; isError: boolean }[] = [];
    const { manager, config } = setup(async (request) => {
      if (request.bot === "cos" && textsOf(request).includes("頼む")) await call(toolsOf(request), "start_bot", { bot: "dev-manager", title: "開発", prompt: "開発" });
      // 続きを頼めるのは、セッションを持った bot だけ。
      if (request.bot === "implementer") request.onSession?.({ sessionId: "s-child", model: "m", agents: [] });
      if (request.bot !== "dev-manager" || answers.length > 0) return;
      const tools = toolsOf(request);
      const job = { bot: "implementer", title: "実装", prompt: "実装" };
      breakSettings(config);
      answers.push(await call(tools, "start_bot", job));
      mendSettings(config);
      const started = await call(tools, "start_bot", job);
      const childId = started.text.match(/id=(b-[\w-]+)/)![1]!;
      while (!(await call(tools, "list_bots")).text.includes(`id=${childId}: 終わった`)) await Bun.sleep(1);
      breakSettings(config);
      answers.push(await call(tools, "tell_bot", { id: childId, text: "続けて" }));
      mendSettings(config);
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    expect(answers.map((answer) => answer.isError)).toEqual([true, true]);
    for (const answer of answers) expect(answer.text).toContain("起動できませんでした");
  });

  test("終わり際に届いた指示で続きを始められないときは、前の報告と一緒にマネージャーへ知らせる", async () => {
    let managerTools: Tools | undefined;
    let childId = "";
    const got: string[] = [];
    const { manager, config } = setup(async (request) => {
      if (request.bot === "cos" && textsOf(request).includes("頼む")) await call(toolsOf(request), "start_bot", { bot: "dev-manager", title: "開発", prompt: "開発" });
      if (request.bot === "implementer") return { text: "直した" };
      if (request.bot !== "dev-manager") return;
      if (!managerTools) {
        managerTools = toolsOf(request);
        await call(managerTools, "start_bot", { bot: "implementer", title: "実装", prompt: "実装" });
        return;
      }
      got.push(...textsOf(request));
      mendSettings(config);
    });
    whileTidying(config, async (jobId) => {
      childId = jobId;
      expect((await call(managerTools!, "tell_bot", { id: childId, text: "もう1つ" })).isError).toBe(false);
      breakSettings(config);
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    expect(got).toHaveLength(1);
    for (const words of [childId, "起動できませんでした", "直した", "届いていないメッセージが1件"]) expect(got[0]).toContain(words);
  });

  test("CoS が立てた bot の続きを始められないときは、前の報告と一緒に CoS へ知らせる", async () => {
    let cosTools: Tools | undefined;
    const got: string[] = [];
    const { manager, config } = setup(async (request) => {
      if (request.bot === "researcher") return { text: "調べた" };
      if (!textsOf(request).includes("頼む")) return void got.push(...textsOf(request));
      cosTools = toolsOf(request);
      await call(cosTools, "start_bot", { bot: "researcher", title: "調べる", prompt: "調べる" });
    });
    whileTidying(config, async (jobId) => {
      await call(cosTools!, "tell_bot", { id: jobId, text: "もう1つ" });
      // 次の1回だけ、担当の設定を読めなくする。
      Object.defineProperty(config, "tracker", {
        configurable: true,
        get() {
          Object.defineProperty(config, "tracker", { configurable: true, writable: true, value: undefined });
          throw new Error("設定が壊れた");
        },
      });
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    const last = got.join("\n");
    for (const words of ["起動できませんでした", "調べた", "届いていないメッセージが1件"]) expect(last).toContain(words);
  });

  test("終わり際に届いた指示で続きを動かした bot は、動いている扱いのままになる", async () => {
    let cosTools: Tools | undefined;
    let turns = 0;
    let listed = "";
    const { manager, config } = setup(async (request) => {
      if (request.bot === "researcher") {
        if (turns++ === 0) return { text: "1回め" };
        await Bun.sleep(5);
        listed = (await call(cosTools!, "list_bots")).text;
        return { text: "2回め" };
      }
      if (!textsOf(request).includes("頼む")) return;
      cosTools = toolsOf(request);
      await call(cosTools, "start_bot", { bot: "researcher", title: "調べる", prompt: "調べる" });
    });
    whileTidying(config, async (jobId) => void (await call(cosTools!, "tell_bot", { id: jobId, text: "もう1つ" })));
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    await Bun.sleep(20);
    // 経過時間が付くのは、番が実際に動いているときだけ。
    expect(listed).toContain("実行中（");
  });

  test("定義を読めず始められない bot は、動いているままにしない", async () => {
    const { manager, config, root } = setup(async (request, start) => {
      if (!textsOf(request).includes("頼む")) return;
      const dir = join(root, "broken-agents");
      mkdirSync(dir);
      symlinkSync(join(root, "nowhere"), join(dir, "gone.md"));
      config.agentsDir = dir;
      await start("調べる");
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    const [finished] = of(manager.log(id).read(), "job_finished");
    expect(finished).toMatchObject({ status: "error" });
    expect(finished!.reply).toContain("起動できませんでした");
  });

  test("ターン数の上限で止まった bot は、作った物を添えて知らせる", async () => {
    const { manager } = setup(async (request, start) => {
      if (request.bot === "researcher") return { status: "max_turns", made: ["https://github.com/alice/x/pull/7"] };
      if (textsOf(request).includes("頼む")) await start("調べる");
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    expect(of(manager.log(id).read(), "job_finished")[0]!.reply).toContain("作った物: https://github.com/alice/x/pull/7");
  });

  test("サーバーが止まって閉じる bot は、作った物を書く", () => {
    const { config, ports } = setup(async () => {});
    let state: CrewState = { bots: [{ id: "b-1", bot: "researcher", title: "t", startedAt: new Date().toISOString(), status: "running", made: ["https://github.com/alice/x/pull/7"] }] };
    const log = new EventLogs().open(join(config.home, "lost.jsonl"));
    log.append({ kind: "job_started", jobId: "b-1", botId: "researcher", description: "t", prompt: "p", detached: true });
    new Crew("c", config, { ...ports, log, load: () => state, save: (patch) => void (state = { ...state, ...patch }) }).recover();
    const [finished] = of(log.read(), "job_finished");
    expect(finished).toMatchObject({ status: "aborted" });
    expect(finished!.reply).toContain("作った物: https://github.com/alice/x/pull/7");
  });

  test("stop_bot で止めた bot は、aborted で終わる", async () => {
    const { manager } = setup(async (request) => {
      if (request.bot === "researcher") {
        await new Promise((_, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }));
        return;
      }
      if (!textsOf(request).includes("頼む")) return;
      const tools = toolsOf(request);
      const started = await call(tools, "start_bot", { bot: "researcher", title: "調べる", prompt: "調べる" });
      await Bun.sleep(5);
      await call(tools, "stop_bot", { id: started.text.match(/id=(b-[\w-]+)/)![1]! });
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    expect(of(manager.log(id).read(), "job_finished")[0]).toMatchObject({ status: "aborted" });
  });

  test.each(["画面の停止", "stop_bot"] as const)("同時の数の空きを待っている bot は、%s で待ちから外れる", async (how) => {
    const release = Promise.withResolvers<void>();
    const ran: string[] = [];
    let waiting = "";
    const { manager, config } = setup(async (request) => {
      if (request.bot === "researcher") {
        ran.push(textsOf(request)[0]!);
        await release.promise;
        return;
      }
      if (!textsOf(request).includes("頼む")) return;
      const tools = toolsOf(request);
      const start = (title: string) => call(tools, "start_bot", { bot: "researcher", title, prompt: title });
      await start("a");
      await start("b");
      waiting = (await start("c")).text.match(/id=(b-[\w-]+)/)![1]!;
      if (how === "stop_bot") await call(tools, "stop_bot", { id: waiting });
    });
    config.maxBots = 2;
    const { id } = manager.create();
    manager.send(id, "頼む");
    const ended = () => of(manager.log(id).read(), "job_finished");
    while (waiting === "") await Bun.sleep(1);
    if (how === "画面の停止") manager.stopBot(id, waiting);
    while (ended().length === 0) await Bun.sleep(1);
    expect(ended()[0]).toMatchObject({ jobId: waiting, status: "aborted" });
    release.resolve();
    await manager.settled(id);
    expect(ran.sort()).toEqual(["a", "b"]);
  });

  test("記録が無い会話は、Claude Code を呼ぶ前に断る", async () => {
    let turns = 0;
    const { config, ports } = setup(async () => void turns++);
    let state: CrewState = { sessionId: "s-gone" };
    const log = new EventLogs().open(join(config.home, "gone.jsonl"));
    const crew = new Crew("c", config, { ...ports, link: async () => ({ state: "missing", sessionId: "s-gone" }), log, load: () => state, save: (patch) => void (state = { ...state, ...patch }) });
    crew.send("1通め", "m1");
    await crew.settled();
    expect(turns).toBe(0);
    expect(of(log.read(), "run_finished")[0]).toMatchObject({ status: "error" });
    expect(of(log.read(), "run_finished")[0]!.detail).toContain("s-gone");
  });

  test("resume に失敗しても、新しいセッションには切り替えない", async () => {
    const resumed: (string | undefined)[] = [];
    const { config, ports } = setup(async (request) => {
      resumed.push(request.resume);
      return { status: "error", detail: "resume_target_not_found", sessionId: undefined };
    });
    let state: CrewState = { sessionId: "s-old" };
    const log = new EventLogs().open(join(config.home, "resume.jsonl"));
    const crew = new Crew("c", config, { ...ports, log, load: () => state, save: (patch) => void (state = { ...state, ...patch }) });
    for (const id of ["m1", "m2"]) {
      crew.send(id, id);
      await crew.settled();
    }
    expect(resumed).toEqual(["s-old", "s-old"]);
    expect(state.sessionId).toBe("s-old");
  });

  test("job_finished の後で控えを保存できずに落ちた bot は、動いている扱いにしない", () => {
    const { config, ports } = setup(async () => {});
    let state: CrewState = { bots: [{ id: "b-1", bot: "researcher", title: "t", startedAt: new Date().toISOString(), status: "running", made: [] }] };
    const log = new EventLogs().open(join(config.home, "stale.jsonl"));
    new Crew("c", config, { ...ports, log, load: () => state, save: (patch) => void (state = { ...state, ...patch }) }).recover();
    expect(state.bots![0]!.status).toBe("aborted");
  });
});

describe("bot-maker を動かせる返事", () => {
  const job = { bot: "bot-maker", title: "作る", prompt: "作る" };

  test("持ち主の文が入った返事では動かせ、知らせだけで始まった返事では動かせない", async () => {
    const answers: { text: string; isError: boolean }[] = [];
    const { manager } = setup(async (request) => {
      if (request.bot === "cos") answers.push(await call(toolsOf(request), "start_bot", job));
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    expect(answers.map((answer) => answer.isError)).toEqual([false, true]);
    expect(answers[1]!.text).toContain("持ち主の文が入った返事でだけ");
  });

  test("知らせだけで始まった返事からは、終わった bot-maker に続きも頼めない", async () => {
    const told: { text: string; isError: boolean }[] = [];
    let jobId = "";
    const { manager } = setup(async (request) => {
      if (request.bot === "bot-maker") return void request.onSession?.({ sessionId: "s-maker", model: "m", agents: [] });
      if (textsOf(request).includes("頼む")) jobId = (await call(toolsOf(request), "start_bot", job)).text.match(/id=(b-[\w-]+)/)![1]!;
      else told.push(await call(toolsOf(request), "tell_bot", { id: jobId, text: "直して" }));
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    expect(told.map((answer) => answer.isError)).toEqual([true]);
    expect(told[0]!.text).toContain("持ち主の文が入った返事でだけ");
  });
});

test("動いている bot は消せず、消した bot は続きから動かさない", async () => {
  const stopped = Promise.withResolvers<void>();
  const removed: { text: string; isError: boolean }[] = [];
  const told: { text: string; isError: boolean }[] = [];
  let writer = "";
  const { manager, config, root } = setup(async (request) => {
    const haiku = { bot: "haiku-maker", title: "詠む", prompt: "詠む" };
    if (request.bot === "haiku-maker") {
      request.onSession?.({ sessionId: "s-haiku", model: "m", agents: [] });
      await stopped.promise;
    } else if (request.bot === "bot-maker") {
      const tools = (request.desk!.instance as unknown as { _registeredTools: Record<"remove_bot", Tools["start_bot"]> })._registeredTools;
      const remove = async () => {
        const { content, isError } = await tools.remove_bot.handler({ name: "haiku-maker" }, {});
        removed.push({ text: content[0]!.text, isError: isError === true });
      };
      await remove();
      stopped.resolve();
      while (floorOf(config).members.values().some((members) => members.live.some((member) => member.record.bot === "haiku-maker"))) await Bun.sleep(5);
      await remove();
    } else if (textsOf(request).includes("頼む")) {
      writer = (await call(toolsOf(request), "start_bot", haiku)).text.match(/id=(b-[\w-]+)/)![1]!;
      await call(toolsOf(request), "start_bot", { bot: "bot-maker", title: "消す", prompt: "消す" });
    } else if (textsOf(request).includes("続き")) told.push(await call(toolsOf(request), "tell_bot", { id: writer, text: "もう1句" }));
  });
  const agentsDir = join(root, "agents");
  copyDefaults(join(import.meta.dir, "..", ".claude", "agents"), agentsDir);
  config.agentsDir = agentsDir;
  expect(addBot({ name: "haiku-maker", description: "俳句を作る", tools: ["Read"], maxTurns: 5, instructions: "## 役割\n俳句の係\n## やること\n詠む。\n## やらないこと\n長い文を書かない\n## 止まる条件\n題が無ければ返す" }, config).ok).toBe(true);
  const { id } = manager.create();
  manager.send(id, "頼む");
  await manager.settled(id);
  expect(removed.map((answer) => answer.isError)).toEqual([true, false]);
  expect(removed[0]!.text).toContain("動いている");
  manager.send(id, "続き");
  await manager.settled(id);
  expect(told.map((answer) => answer.isError)).toEqual([true]);
  expect(told[0]!.text).toContain("定義が無い");
});

test("返事の後始末で失敗しても、サーバーを落とさず、次の1通を受ける", async () => {
  const { config, ports } = setup(async () => {});
  let broken = true;
  let state: CrewState = {};
  const log = new EventLogs().open(join(config.home, "broken.jsonl"));
  const crew = new Crew("c", config, {
    ...ports,
    log,
    load: () => state,
    save: (patch) => {
      if (broken && patch.lastStatus) throw new Error("保存できない");
      state = { ...state, ...patch };
    },
  });
  crew.send("1通め", "m1");
  await crew.settled();
  broken = false;
  crew.send("2通め", "m2");
  await crew.settled();
  expect(of(log.read(), "run_finished").length).toBe(2);
});

test("返事の後始末の例外は記録し、待っていた文は次に送るまで始めない", async () => {
  let turns = 0;
  const { config, ports } = setup(async () => void turns++);
  let saves = 0;
  let state: CrewState = {};
  const log = new EventLogs().open(join(config.home, "held.jsonl"));
  const crew = new Crew("c", config, {
    ...ports,
    log,
    load: () => state,
    save: (patch) => {
      // 2回めの控えは、返事が1通めを受け取るとき。
      if (patch.kept && ++saves === 2) throw new Error("保存できない");
      state = { ...state, ...patch };
    },
  });
  crew.send("1通め", "m1");
  crew.send("2通め", "m2");
  await crew.settled();
  expect(turns).toBe(0);
  expect(of(log.read(), "run_finished")).toMatchObject([{ status: "error" }]);
  expect(of(log.read(), "run_finished")[0]!.detail).toContain("後処理に失敗しました");
});
