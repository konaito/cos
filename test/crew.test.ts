import { afterAll, describe, expect, jest, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyDefaults } from "../src/server/agents.ts";
import type { TurnRequest, TurnResult } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { EventLogs } from "../src/server/events.ts";
import { floorOf } from "../src/server/floor.ts";
import { Ledger } from "../src/server/ledger.ts";
import type { LogEvent, PersistedBody } from "../src/shared/protocol.ts";
import type { Letter } from "../src/server/mail.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

type Turn = Omit<TurnRequest, "pause"> & {
  say: (text: string) => void;
  use: (tool: string, input?: object) => Promise<{ text: string; isError: boolean }>;
  // 道具の区切り。途中で届いた文を受け取る。
  pause: () => string[];
  wait: (gate: Promise<unknown>) => Promise<void>;
  text: string;
};
type Script = (turn: Turn) => Promise<string | Partial<TurnResult> | void>;

function world(script: Script, patch: Partial<Config> = {}, home = "") {
  const root = home === "" ? mkdtempSync(join(tmpdir(), "cos-crew-")) : home;
  if (home === "") roots.push(root);
  const config: Config = { ...loadConfig({ home: root, space: join(root, "space"), settingsFile: join(root, "config.json"), agentsRoot: join(import.meta.dir, "..") }), camHome: undefined, tracker: undefined, bashGuard: undefined, maxBots: 6, ...patch };
  const turns: TurnRequest[] = [];
  let sessions = 0;
  const turn = async (_config: Config, request: TurnRequest): Promise<TurnResult> => {
    turns.push(request);
    const { signal } = request;
    const sessionId = request.resume ?? `s-${++sessions}`;
    const base = { sessionId, durationMs: 1, rounds: 1, made: [], unread: [] as Letter[] };
    request.onSession?.({ sessionId, agents: [] });
    const tools = (request.desk?.instance as unknown as { _registeredTools: Record<string, { handler: (input: object, extra: object) => Promise<{ content: { text: string }[]; isError?: boolean }> }> } | undefined)?._registeredTools;
    try {
      const out = await script({
        ...request,
        text: request.letters.map((letter) => letter.text).join("\n"),
        say: (text) => request.onEvent({ kind: "text", text }),
        pause: () => (request.more?.() ?? []).map((letter) => letter.text),
        use: async (tool, input = {}) => {
          const { content, isError } = await tools![tool]!.handler(input, {});
          return { text: content[0]!.text, isError: isError === true };
        },
        wait: (gate) =>
          new Promise((resolve, reject) => {
            if (signal.aborted) reject(signal.reason);
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            void gate.then(() => resolve());
          }),
      });
      return { ...base, status: "done", text: "", ...(typeof out === "string" ? { text: out } : out) } as TurnResult;
    } catch (error) {
      if (!signal.aborted) throw error;
      return { ...base, status: "aborted", detail: "止められた", text: "" };
    }
  };
  const manager = new ConversationManager(config, new EventLogs(), { turn, link: async () => ({ state: "none" }) });
  return { config, manager, turns, root };
}

const gate = () => Promise.withResolvers<void>();
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw new Error("2秒待っても、その状態にならなかった");
}
const idOf = (text: string) => /id=([\w-]+)/.exec(text)![1]!;
const kinds = (events: LogEvent[], kind: LogEvent["kind"]) => events.filter((event) => event.kind === kind);
const index = (events: LogEvent[], check: (event: LogEvent) => boolean) => events.findIndex(check);

describe("CoS は bot を待たない", () => {
  test("3体が動いている間に聞くと、待たずに答え、終わったものから知らせが届く", async () => {
    const gates = { A: gate(), B: gate(), C: gate() };
    const { manager } = world(async ({ bot, text, use, wait }) => {
      if (bot === "researcher") {
        const name = text as "A" | "B" | "C";
        await wait(gates[name].promise);
        return `${name} の結果`;
      }
      if (text === "頼む") {
        await Promise.all(["A", "B", "C"].map((name) => use("start_bot", { bot: "researcher", title: name, prompt: name })));
        return "頼んだ";
      }
      if (text === "いまどう？") return (await use("list_bots")).text;
      return "受け取った";
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await until(() => !manager.get(id)!.replying);
    expect(manager.get(id)).toMatchObject({ running: true, replying: false });
    expect(manager.jobs().filter((job) => job.status === "running").length).toBe(3);

    manager.send(id, "いまどう？");
    await until(() => !manager.get(id)!.replying);
    expect(kinds(manager.log(id).read(), "run_finished").length).toBe(2);
    expect(kinds(manager.log(id).read(), "job_finished").length).toBe(0);

    gates.B.resolve();
    await until(() => kinds(manager.log(id).read(), "notices").length === 1 && !manager.get(id)!.replying);
    expect(manager.jobs().filter((job) => job.status === "running").map((job) => job.description).sort()).toEqual(["A", "C"]);
    gates.A.resolve();
    gates.C.resolve();
    await manager.settled(id);
    const reported = manager.log(id).read().flatMap((event) => (event.kind === "notices" ? event.jobIds : []));
    expect(new Set(reported).size).toBe(3);
    expect(reported.length).toBe(3);
  });

  test("マネージャーの下でも、先に終わった実装の検証が、遅い実装を待たずに始まる", async () => {
    const slow = gate();
    const { manager } = world(async ({ bot, text, use, wait }) => {
      if (bot === "cos") return text === "頼む" ? void (await use("start_bot", { bot: "dev-manager", title: "開発", prompt: "開発" })) : "済んだ";
      if (bot === "implementer") {
        if (text === "遅い") await wait(slow.promise);
        return `${text}実装`;
      }
      if (bot === "verifier") return "見た";
      if (text === "開発") {
        await use("start_bot", { bot: "implementer", title: "速い", prompt: "速い" });
        await use("start_bot", { bot: "implementer", title: "遅い", prompt: "遅い" });
        return "待っている";
      }
      if (text.includes("速い実装")) await use("start_bot", { bot: "verifier", title: "速いの検証", prompt: "検証" });
      if (text.includes("見た")) slow.resolve();
      return "全部済んだ";
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await until(() => manager.get(id)!.running);
    await manager.settled(id);
    const events = manager.log(id).read();
    const slowId = events.flatMap((event) => (event.kind === "job_started" && event.description === "遅い" ? [event.jobId] : []))[0];
    const verified = index(events, (event) => event.kind === "job_started" && event.botId === "verifier");
    expect(verified).toBeGreaterThan(-1);
    expect(verified).toBeLessThan(index(events, (event) => event.kind === "job_finished" && event.jobId === slowId));
    const manager1 = events.filter((event) => event.kind === "job_finished" && event.botId === "dev-manager");
    expect(manager1).toHaveLength(1);
    expect(manager1[0]).toMatchObject({ status: "done", reply: "全部済んだ" });
  });
});

describe("1体ごとに切り離す", () => {
  const holding = (gates: Record<string, ReturnType<typeof gate>>): Script => async ({ bot, text, use, wait }) => {
    if (bot === "researcher") {
      await wait(gates[text]!.promise);
      return `${text}の結果`;
    }
    const [verb, ...names] = text.split(" ");
    if (verb === "頼む") for (const name of names) await use("start_bot", { bot: "researcher", title: name, prompt: name });
    if (verb === "一覧") return (await use("list_bots")).text;
    if (verb === "止める") return JSON.stringify(await use("stop_bot", { id: names[0] }));
    if (verb === "送る") return JSON.stringify(await use("tell_bot", { id: names[0], text: "追加" }));
    return "";
  };

  test("別の会話の bot は、一覧に出ず、止めることも送ることもできない", async () => {
    const gates = { x: gate(), y: gate(), z: gate(), w: gate() };
    const said: string[] = [];
    const script = holding(gates);
    const { manager } = world(async (turn) => {
      const out = await script(turn);
      if (turn.bot === "cos" && typeof out === "string") said.push(out);
      return out;
    });
    const [a, b] = [manager.create().id, manager.create().id];
    const ask = async (id: string, text: string) => {
      const before = said.length;
      manager.send(id, text);
      await until(() => said.length > before && !manager.get(id)!.replying);
      return said.at(-1)!;
    };
    await ask(a, "頼む x y z");
    await ask(b, "頼む w");
    const [listA, listB] = [await ask(a, "一覧"), await ask(b, "一覧")];
    expect(listA.match(/「\w」/g)).toEqual(["「x」", "「y」", "「z」"]);
    expect(listB.match(/「\w」/g)).toEqual(["「w」"]);
    const other = idOf(listB);
    expect(await ask(a, `止める ${other}`)).toContain('"isError":true');
    expect(await ask(a, `送る ${other}`)).toContain('"isError":true');
    expect(manager.stopBot(a, other)).toBe(false);
    expect(manager.jobs().find((job) => job.jobId === other)?.status).toBe("running");
    for (const each of Object.values(gates)) each.resolve();
    await Promise.all([manager.settled(a), manager.settled(b)]);
  });

  test("1体を止めても、残りは最後まで動く", async () => {
    const gates = { x: gate(), y: gate(), z: gate() };
    const { manager } = world(holding(gates));
    const { id } = manager.create();
    manager.send(id, "頼む x y z");
    await until(() => manager.jobs().length === 3 && !manager.get(id)!.replying);
    const target = manager.jobs().find((job) => job.description === "y")!;
    expect(manager.stopBot(id, target.jobId)).toBe(true);
    await until(() => manager.jobs().find((job) => job.jobId === target.jobId)!.status === "aborted");
    gates.x.resolve();
    gates.z.resolve();
    await manager.settled(id);
    expect(Object.fromEntries(manager.jobs().map((job) => [job.description, job.status]))).toEqual({ x: "done", y: "aborted", z: "done" });
  });

  test("1体の例外と利用上限は、ほかの bot と CoS を止めない。利用上限はやり直さない", async () => {
    let limited = 0;
    const { manager } = world(async ({ bot, text, use }) => {
      if (bot === "cos") return text === "頼む" ? void (await Promise.all(["落ちる", "上限", "普通"].map((name) => use("start_bot", { bot: "researcher", title: name, prompt: name })))) : "見た";
      if (text === "落ちる") throw new Error("落ちた");
      if (text === "上限") return { status: "usage_limit", detail: "上限", text: "", limit: { message: "上限" }, unread: [], rounds: ++limited };
      return "できた";
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    expect(Object.fromEntries(manager.jobs().map((job) => [job.description, job.status]))).toEqual({ 落ちる: "error", 上限: "usage_limit", 普通: "done" });
    expect(limited).toBe(1);
    expect(manager.get(id)!.lastStatus).toBe("done");
  });

  test("時間が何日経っても、CoS の返事、マネージャー、下の bot は止まらない", async () => {
    jest.useFakeTimers();
    try {
      const hold = gate();
      const { manager, turns } = world(async ({ bot, text, use, wait }) => {
        if (bot === "cos" && text === "頼む") await use("start_bot", { bot: "dev-manager", title: "開発", prompt: "開発" });
        else if (bot === "dev-manager" && text === "開発") return void (await use("start_bot", { bot: "implementer", title: "実装", prompt: "実装" }));
        else if (bot !== "implementer") return "済み";
        await wait(hold.promise);
      });
      const { id } = manager.create();
      manager.send(id, "頼む");
      // 偽の時計の間は Bun.sleep で待つ until を使わず、約束の処理だけを回す。
      for (let i = 0; i < 1000 && turns.length < 3; i++) await Promise.resolve();
      expect(turns.map((turn) => turn.bot).sort()).toEqual(["cos", "dev-manager", "implementer"]);
      jest.advanceTimersByTime(7 * 24 * 60 * 60_000);
      expect(turns.map((turn) => turn.signal.aborted)).toEqual([false, false, false]);
      expect(manager.get(id)).toMatchObject({ replying: true, running: true });
      expect(manager.jobs().map((job) => job.status)).toEqual(["running", "running"]);
      jest.useRealTimers();
      hold.resolve();
      await manager.settled(id);
      expect(manager.jobs().map((job) => job.status)).toEqual(["done", "done"]);
      expect(manager.get(id)!.lastStatus).toBe("done");
    } finally {
      jest.useRealTimers();
    }
  });

  test("マネージャーを止めると、下の bot ごと止まる", async () => {
    const { manager } = world(async ({ bot, use, wait, text }) => {
      if (bot === "cos") return text === "頼む" ? void (await use("start_bot", { bot: "dev-manager", title: "開発", prompt: "開発" })) : "見た";
      if (bot === "dev-manager") return void (await use("start_bot", { bot: "implementer", title: "実装", prompt: "実装" }));
      await wait(new Promise(() => {}));
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await until(() => manager.jobs().length === 2 && !manager.get(id)!.replying);
    expect(manager.stopBot(id, manager.jobs().find((job) => job.botId === "dev-manager")!.jobId)).toBe(true);
    await manager.settled(id);
    expect(Object.fromEntries(manager.jobs().map((job) => [job.botId, job.status]))).toEqual({ "dev-manager": "aborted", implementer: "aborted" });
  });

  test("全部止めると、CoS の返事と、マネージャーの下の bot まで止まる", async () => {
    const { manager } = world(async ({ bot, use, wait }) => {
      if (bot === "cos") await use("start_bot", { bot: "dev-manager", title: "開発", prompt: "開発" });
      if (bot === "dev-manager") return void (await use("start_bot", { bot: "implementer", title: "実装", prompt: "実装" }));
      await wait(new Promise(() => {}));
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await until(() => manager.jobs().length === 2);
    expect(manager.stop(id, "all")).toBe(true);
    await manager.settled(id);
    expect(manager.jobs().map((job) => job.status)).toEqual(["aborted", "aborted"]);
    expect(manager.get(id)).toMatchObject({ running: false, lastStatus: "aborted" });
  });

  test("ターン数の上限で止まった bot の担当を次の bot が引き継ぎ、マネージャーが終わると外れる", async () => {
    const ledger = mkdtempSync(join(tmpdir(), "cos-ledger-"));
    roots.push(ledger);
    const [script, called] = [join(ledger, "tracker.ts"), join(ledger, "called.txt")];
    writeFileSync(script, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(called)}, process.argv[2] + "\\n");\n`);
    const codes: number[] = [];
    const { manager } = world(
      async ({ bot, id, text, use, claims }) => {
        if (bot === "cos") return text === "頼む" ? void (await use("start_bot", { bot: "dev-manager", title: "開発", prompt: "開発" })) : "見た";
        if (bot === "dev-manager") {
          if (text === "開発" || text.includes("途中まで")) await use("start_bot", { bot: "implementer", title: "実装", prompt: text === "開発" ? "1" : "2" });
          return "済み";
        }
        codes.push((await claims!.claim("alice/x", 3, id)).code);
        return text === "1" ? { status: "max_turns", text: "途中まで" } : "できた";
      },
      { tracker: { script, aliases: [], reads: [] } },
    );
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    expect(codes).toEqual([0, 0]);
    expect(readFileSync(called, "utf8")).toBe("claim\nrelease\n");
  });

  test("同時に動く数の上限を超えた分は、空くまで待つ。待っているマネージャーは数えない", async () => {
    let now = 0;
    let most = 0;
    const { manager } = world(
      async ({ bot, use, text }) => {
        if (bot === "cos") return text === "頼む" ? void (await use("start_bot", { bot: "dev-manager", title: "開発", prompt: "開発" })) : "見た";
        if (bot === "dev-manager") return text === "開発" ? void (await Promise.all([1, 2, 3, 4, 5].map((n) => use("start_bot", { bot: "implementer", title: `${n}`, prompt: `${n}` })))) : "全部済み";
        most = Math.max(most, ++now);
        await Bun.sleep(20);
        now--;
        return "できた";
      },
      { maxBots: 2 },
    );
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    expect(most).toBe(2);
    expect(manager.jobs().every((job) => job.status === "done")).toBe(true);
  });

  test("同時に動く数の上限は、設定が無ければ無く、config.example.json を写しても掛からない", () => {
    const env = process.env.COS_MAX_BOTS;
    delete process.env.COS_MAX_BOTS;
    try {
      for (const settingsFile of [join(tmpdir(), "cos-no-settings.json"), join(import.meta.dir, "..", "config.example.json")]) {
        expect(loadConfig({ settingsFile }).maxBots).toBeUndefined();
      }
      process.env.COS_MAX_BOTS = "3";
      expect(loadConfig({ settingsFile: join(tmpdir(), "cos-no-settings.json") }).maxBots).toBe(3);
    } finally {
      if (env === undefined) delete process.env.COS_MAX_BOTS;
      else process.env.COS_MAX_BOTS = env;
    }
  });

  test("何も設定しなければ、返らない bot があっても、9体以上が同時に始まって終わる", async () => {
    const stuck = gate();
    const rest = gate();
    const names = Array.from({ length: 12 }, (_, n) => `${n + 1}`);
    let now = 0;
    const { manager } = world(
      async ({ bot, use, text, wait }) => {
        if (bot === "cos") {
          if (text === "頼む") await use("start_bot", { bot: "researcher", title: "固まる", prompt: "固まる" });
          if (text === "続けて頼む") await Promise.all(names.map((name) => use("start_bot", { bot: "researcher", title: name, prompt: name })));
          return "受けた";
        }
        now++;
        await wait(text === "固まる" ? stuck.promise : rest.promise);
        now--;
        return "できた";
      },
      { maxBots: loadConfig({ settingsFile: join(tmpdir(), "cos-no-settings.json") }).maxBots },
    );
    const { id } = manager.create();
    manager.send(id, "頼む");
    await until(() => now === 1);
    manager.send(id, "続けて頼む");
    await until(() => now === names.length + 1);
    rest.resolve();
    await until(() => manager.jobs().filter((job) => job.status === "done").length === names.length);
    expect(manager.jobs().filter((job) => job.status === "running").map((job) => job.description)).toEqual(["固まる"]);
    stuck.resolve();
    await manager.settled(id);
  });
});

describe("渡せる相手と権限は広がらない", () => {
  test("CoS はワーカーを、マネージャーは一覧の外を立てられない", async () => {
    const refused: boolean[] = [];
    const { manager, turns } = world(async ({ bot, text, use }) => {
      const attempt = async (target: string) => refused.push((await use("start_bot", { bot: target, title: target, prompt: "仕事" })).isError);
      if (bot === "cos" && text === "頼む") {
        for (const target of ["implementer", "verifier", "cos", "general-purpose"]) await attempt(target);
        await use("start_bot", { bot: "dev-manager", title: "開発", prompt: "開発" });
      }
      if (bot === "dev-manager" && text === "開発") {
        for (const target of ["researcher", "progress", "dev-manager", "cos"]) await attempt(target);
        await use("start_bot", { bot: "implementer", title: "実装", prompt: "実装" });
      }
      return "済み";
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    expect(refused).toEqual(Array(8).fill(true));
    expect(manager.jobs().map((job) => job.botId).sort()).toEqual(["dev-manager", "implementer"]);
    expect(turns.find((turn) => turn.bot === "implementer")!.desk).toBeUndefined();
    const managerTools = Object.keys((turns.find((turn) => turn.bot === "dev-manager")!.desk!.instance as unknown as { _registeredTools: object })._registeredTools);
    expect(managerTools.sort()).toEqual(["list_bots", "start_bot", "stop_bot", "tell_bot"]);
  });

  test("CoS は、マネージャーが立てた bot に触れない", async () => {
    const answers: boolean[] = [];
    let worker = "";
    const { manager } = world(async ({ bot, text, use, wait }) => {
      if (bot === "cos" && text === "頼む") return void (await use("start_bot", { bot: "dev-manager", title: "開発", prompt: "開発" }));
      if (bot === "cos" && text === "触る") for (const tool of ["stop_bot", "tell_bot"]) answers.push((await use(tool, { id: worker, text: "x" })).isError);
      if (bot === "dev-manager" && text === "開発") worker = idOf((await use("start_bot", { bot: "implementer", title: "実装", prompt: "実装" })).text);
      if (bot === "implementer") await wait(new Promise(() => {}));
      return "";
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await until(() => worker !== "" && !manager.get(id)!.replying);
    manager.send(id, "触る");
    await until(() => answers.length === 2);
    expect(answers).toEqual([true, true]);
    manager.stop(id, "all");
    await manager.settled(id);
  });

  test("合格を控えるのは、verifier が最後まで終えた報告だけ", async () => {
    const head = "a".repeat(40);
    const passed = (number: number) => `判定: 合格 alice/x#${number} ${head}`;
    const { manager, config } = world(async ({ bot, text, use }) => {
      if (bot === "cos") return text === "頼む" ? void (await use("start_bot", { bot: "dev-manager", title: "開発", prompt: "開発" })) : "見た";
      if (bot === "dev-manager") {
        if (text !== "開発") return passed(9);
        await use("start_bot", { bot: "implementer", title: "実装", prompt: "1" });
        await use("start_bot", { bot: "verifier", title: "検証", prompt: "2" });
        await use("start_bot", { bot: "verifier", title: "途中", prompt: "3" });
        return "";
      }
      return text === "3" ? { status: "max_turns", text: passed(3) } : passed(Number(text));
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    const { approvals } = floorOf(config);
    expect([1, 2, 3, 9].map((number) => approvals.head("alice/x", number))).toEqual([undefined, head, undefined, undefined]);
  });
});

describe("ターン数の上限", () => {
  // 本物の Claude Code と同じく、渡された上限を超える番は max_turns で切る。
  const spend = (need: number, { maxTurns }: Pick<TurnRequest, "maxTurns">) => ({ rounds: Math.min(need, maxTurns!), ...(need > maxTurns! ? { status: "max_turns" as const, detail: `ターン数の上限（${maxTurns! + 1}）に達しました` } : {}) });
  const startDev = { bot: "dev-manager", title: "開発", prompt: "開発" };
  const startImpl = { bot: "implementer", title: "実装", prompt: "実装" };
  const devOf = (manager: ReturnType<typeof world>["manager"]) => manager.jobs().find((job) => job.botId === "dev-manager")!;

  test("知らせで何度も起きるマネージャーは、番の合計が定義の上限を超えても終わる", async () => {
    let wakes = 0;
    const { manager, turns } = world(async (request) => {
      if (request.bot === "cos") return request.text === "頼む" ? void (await request.use("start_bot", startDev)) : "見た";
      if (request.bot !== "dev-manager") return "できた";
      if (++wakes <= 5) await request.use("start_bot", startImpl);
      return spend(20, request);
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    const budgets = turns.filter((turn) => turn.bot === "dev-manager").map((turn) => turn.maxTurns);
    expect(devOf(manager).status).toBe("done");
    expect(budgets.length).toBe(6);
    expect(new Set(budgets).size).toBe(1);
  });

  test("1回の作業で終わらない bot は止まり、文には定義の上限が出る", async () => {
    const { manager, turns } = world(async (request) => {
      if (request.bot === "cos") return request.text === "頼む" ? void (await request.use("start_bot", startDev)) : "見た";
      return spend(Number.POSITIVE_INFINITY, request);
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    const dev = turns.filter((turn) => turn.bot === "dev-manager");
    expect(dev.length).toBe(1);
    expect(devOf(manager).status).toBe("max_turns");
    const [finished] = kinds(manager.log(id).read(), "job_finished") as Extract<LogEvent, { kind: "job_finished" }>[];
    expect(finished!.reply).toContain(`ターン数の上限（1回の作業で最大${dev[0]!.maxTurns}ターン）に達しました`);
  });

  test("bot を立て続けるマネージャーは、合計の上限で下の bot ごと止まる", async () => {
    const { manager, turns } = world(async (request) => {
      if (request.bot === "cos") return request.text === "頼む" ? void (await request.use("start_bot", startDev)) : "見た";
      if (request.bot !== "dev-manager") return "できた";
      await request.use("start_bot", startImpl);
      return spend(45, request);
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    const budgets = turns.filter((turn) => turn.bot === "dev-manager").map((turn) => turn.maxTurns!);
    const full = budgets[0]!;
    expect(budgets.reduce((sum, budget) => sum + Math.min(45, budget), 0)).toBe(full * 10);
    expect(devOf(manager).status).toBe("max_turns");
    const finished = kinds(manager.log(id).read(), "job_finished") as Extract<LogEvent, { kind: "job_finished" }>[];
    expect(finished.find((event) => event.botId === "dev-manager")!.reply).toContain(`ターン数の上限（合計で最大${full * 10}ターン）に達しました`);
    expect(manager.jobs().filter((job) => job.status === "running")).toEqual([]);
  });
});

describe("待ちの文", () => {
  test("返事の途中に送った文は、送った順に1回ずつ渡る。取り消した文は渡らない", async () => {
    const hold = gate();
    const got: string[] = [];
    const { manager } = world(async ({ text, wait }) => {
      got.push(text);
      if (text === "1") await wait(hold.promise);
    });
    const { id } = manager.create();
    manager.send(id, "1", "m-1");
    await until(() => got.length === 1);
    manager.send(id, "2", "m-2");
    manager.send(id, "3", "m-3");
    manager.send(id, "4", "m-4");
    manager.send(id, "2", "m-2");
    expect(manager.cancel(id, "m-3")).toBe(true);
    expect(manager.cancel(id, "m-1")).toBe(false);
    hold.resolve();
    await manager.settled(id);
    expect(got).toEqual(["1", "2", "4"]);
    expect(manager.cancel(id, "m-2")).toBe(false);
  });

  test("道具の区切りがあれば、同じ返事の中で渡る", async () => {
    const hold = gate();
    const during: string[][] = [];
    const { manager, turns } = world(async ({ wait, pause }) => {
      await wait(hold.promise);
      during.push(pause());
    });
    const { id } = manager.create();
    manager.send(id, "1");
    await until(() => turns.length === 1);
    manager.send(id, "2");
    manager.send(id, "3");
    hold.resolve();
    await manager.settled(id);
    expect(during).toEqual([["2", "3"]]);
    expect(kinds(manager.log(id).read(), "user")).toMatchObject([{ text: "1" }, { text: "2", during: true }, { text: "3", during: true }]);
  });

  test("途中で足したが読まれなかった文は、次の返事で渡し直す", async () => {
    const got: string[] = [];
    const hold = gate();
    const { manager, turns } = world(async (turn) => {
      got.push(turn.text);
      if (turn.text !== "1") return;
      await turn.wait(hold.promise);
      return { unread: turn.more!() };
    });
    const { id } = manager.create();
    manager.send(id, "1");
    await until(() => turns.length === 1);
    manager.send(id, "2");
    hold.resolve();
    await manager.settled(id);
    expect(got).toEqual(["1", "2"]);
  });

  test("返事だけを止めると、bot は動き続け、待ちの文が次に渡る", async () => {
    const work = gate();
    const got: string[] = [];
    const { manager } = world(async ({ bot, text, use, wait }) => {
      if (bot === "researcher") {
        await wait(work.promise);
        return "結果";
      }
      got.push(text);
      if (text !== "頼む") return "";
      await use("start_bot", { bot: "researcher", title: "調べ", prompt: "調べ" });
      await wait(new Promise(() => {}));
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await until(() => manager.jobs().length === 1);
    manager.send(id, "次");
    expect(manager.stop(id, "reply")).toBe(true);
    await until(() => got.includes("次") && !manager.get(id)!.replying);
    expect(manager.jobs()[0]!.status).toBe("running");
    work.resolve();
    await manager.settled(id);
    expect(manager.jobs()[0]!.status).toBe("done");
    expect(got.at(-1)).toContain("サーバーからの知らせ");
  });

  test("利用上限で読まれなかった文は残り、次に送ったときに一緒に渡る。自分では再開しない", async () => {
    const got: string[] = [];
    const { manager } = world(async ({ text, letters }) => {
      got.push(text);
      if (got.length === 1) return { status: "usage_limit", detail: "上限", limit: { message: "上限" }, unread: letters };
    });
    const { id } = manager.create();
    manager.send(id, "1");
    await manager.settled(id);
    await Bun.sleep(30);
    expect(got).toEqual(["1"]);
    manager.send(id, "2");
    await manager.settled(id);
    expect(got).toEqual(["1", "1\n2"]);
  });
});

describe("CoS の返事の失敗", () => {
  test("頼んだ返事が失敗しても bot の結果は届く。知らせの返事も失敗したら、くり返さない", async () => {
    let replies = 0;
    const { manager } = world(async ({ bot, text, use }) => {
      if (bot !== "cos") return "結果";
      replies++;
      if (text === "頼む") await use("start_bot", { bot: "researcher", title: "調べ", prompt: "調べ" });
      return { status: "error", detail: "落ちた" };
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    await Bun.sleep(30);
    expect(replies).toBe(2);
    expect(manager.get(id)).toMatchObject({ running: false, lastStatus: "error" });
  });
});

describe("bot とのやりとり", () => {
  test("動いている bot には区切りで、終わった bot には続きから届く", async () => {
    const hold = gate();
    const got: string[] = [];
    let worker = "";
    const { manager, turns } = world(async ({ bot, text, use, wait, pause }) => {
      if (bot === "researcher") {
        got.push(text);
        if (text !== "調べ") return "直した";
        await wait(hold.promise);
        got.push(...pause());
        return "最初の結果";
      }
      if (text === "頼む") worker = idOf((await use("start_bot", { bot: "researcher", title: "調べ", prompt: "調べ" })).text);
      if (text === "足す" || text === "直す") await use("tell_bot", { id: worker, text });
      return "";
    });
    const { id } = manager.create();
    const ask = async (text: string) => {
      manager.send(id, text);
      await until(() => !manager.get(id)!.replying);
    };
    await ask("頼む");
    await ask("足す");
    hold.resolve();
    await manager.settled(id);
    await ask("直す");
    await manager.settled(id);
    expect(got).toEqual(["調べ", "足す", "直す"]);
    const [first, second] = turns.filter((turn) => turn.bot === "researcher");
    expect(first!.resume).toBeUndefined();
    expect(second!.resume).toBeDefined();
    expect(manager.jobs()).toHaveLength(1);
    expect(manager.jobs()[0]).toMatchObject({ status: "done", reply: "直した" });
  });
});

test("続きの会話で立てられる bot が変わったら、いまの一覧を1回だけ渡す", async () => {
  const root = mkdtempSync(join(tmpdir(), "cos-catalog-"));
  roots.push(root);
  const agentsDir = join(root, ".claude", "agents");
  mkdirSync(join(agentsDir, "local"), { recursive: true });
  copyDefaults(join(import.meta.dir, "..", ".claude", "agents"), agentsDir);
  const got: string[] = [];
  const { manager } = world(async ({ text }) => void got.push(text), { agentsRoot: root, agentsDir });
  const { id } = manager.create();
  const ask = async (text: string) => {
    manager.send(id, text);
    await manager.settled(id);
  };
  await ask("1");
  await ask("2");
  writeFileSync(join(agentsDir, "local", "upper.md"), "---\nname: upper\ndescription: 大文字にする\n---\n");
  await ask("3");
  await ask("4");
  expect([got[0], got[1], got[3]]).toEqual(["1", "2", "4"]);
  expect(got[2]).toContain("- upper: 大文字にする");
  expect(got[2]!.endsWith("\n3")).toBe(true);
});

describe("サーバーの立て直し", () => {
  test("動いていた bot は止まったと知らせ、待ちの文は1回だけ渡り、続きから動かせる", async () => {
    const before = world(async ({ bot, text, use, wait }) => {
      if (bot === "cos" && text === "頼む") await use("start_bot", { bot: "researcher", title: "調べ", prompt: "調べ" });
      await wait(new Promise(() => {}));
    });
    const { id } = before.manager.create();
    before.manager.send(id, "頼む", "m-1");
    await until(() => before.turns.length === 2);
    before.manager.send(id, "待ち", "m-2");
    const job = before.manager.jobs()[0]!;

    // 同じプロセスの中では枠を置き場ごとに共有するので、止まったサーバーの分は、記録の写しから立て直して確かめる。
    const home = mkdtempSync(join(tmpdir(), "cos-crew-"));
    roots.push(home);
    cpSync(before.root, home, { recursive: true });
    const got: string[] = [];
    const after = world(async ({ bot, text, use, resume }) => {
      if (bot === "researcher") return `続き ${resume !== undefined}`;
      got.push(text);
      if (text.includes("待ち")) await use("tell_bot", { id: job.jobId, text: "続けて" });
    }, {}, home);
    await after.manager.recover();
    after.manager.send(id, "待ち", "m-2");
    await after.manager.settled(id);

    expect(got).toHaveLength(2);
    expect(got[0]).toContain("サーバーが停止した");
    expect(got[0]!.endsWith("待ち")).toBe(true);
    expect(got[1]).toContain("続き true");
    const events = after.manager.log(id).read();
    expect(kinds(events, "run_finished")[0]).toMatchObject({ status: "aborted", interrupted: true });
    expect(after.manager.jobs()[0]).toMatchObject({ jobId: job.jobId, status: "done", reply: "続き true" });
    before.manager.cancel(id, "m-2");
    before.manager.stop(id, "all");
    await before.manager.settled(id);
  });

  test("途中で終わった返事が受け取っていた知らせと文は、立て直した後に渡し直す。2回立て直しても1回だけ", async () => {
    const got: string[] = [];
    const home = mkdtempSync(join(tmpdir(), "cos-crew-"));
    roots.push(home);
    const dir = join(home, "conversations");
    mkdirSync(dir, { recursive: true });
    const events = [
      { kind: "user", text: "頼む" },
      { kind: "job_started", jobId: "b-1", botId: "researcher", description: "調べ", prompt: "調べ", detached: true },
      { kind: "run_finished", status: "done", durationMs: 1 },
      { kind: "job_finished", jobId: "b-1", botId: "researcher", status: "done", reply: "結果だ" },
      { kind: "notices", jobIds: ["b-1"] },
      { kind: "user", text: "追加", messageId: "m-9", during: true },
    ];
    writeFileSync(join(dir, "c-1.jsonl"), events.map((event, i) => `${JSON.stringify({ ...event, seq: i + 1, at: "2026-12-28T00:00:00.000Z" })}\n`).join(""));
    writeFileSync(join(dir, "c-1.json"), JSON.stringify({ id: "c-1", title: "t", createdAt: "", updatedAt: "" }));
    for (let i = 0; i < 2; i++) {
      const { manager } = world(async ({ text }) => void got.push(text), {}, home);
      await manager.recover();
      await manager.settled("c-1");
    }
    expect(got).toHaveLength(1);
    expect(got[0]).toContain("追加");
    expect(got[0]).toContain("結果だ");
  });
});

test("立て直しで閉じた bot の時間に、サーバーが止まっていた間を含めない", () => {
  const event = (seq: number, minute: string, body: PersistedBody): LogEvent => ({ ...body, seq, at: `2026-12-01T00:${minute}:00.000Z` });
  const ledger = new Ledger([
    event(1, "00", { kind: "job_started", jobId: "b-1", botId: "researcher", description: "調べ", prompt: "調べ", detached: true }),
    event(2, "10", { kind: "job_finished", jobId: "b-1", botId: "researcher", status: "done", reply: "" }),
    event(3, "20", { kind: "job_resumed", jobId: "b-1" }),
    event(4, "23", { kind: "text", text: "途中", jobId: "b-1" }),
  ]);
  expect(ledger.ranMs.get("b-1")).toBe(3 * 60_000);
});

test("持ち主が何も言わないまま、続きを頼み続けることはできない", async () => {
  let resumed = 0;
  let worker = "";
  const { manager } = world(async ({ bot, text, use }) => {
    if (bot === "researcher") return `${++resumed}回め`;
    if (text === "頼む") worker = idOf((await use("start_bot", { bot: "researcher", title: "調べ", prompt: "調べ" })).text);
    else await use("tell_bot", { id: worker, text: "もう1回" });
    return "";
  });
  const { id } = manager.create();
  manager.send(id, "頼む");
  await manager.settled(id);
  expect(resumed).toBe(30);
});
