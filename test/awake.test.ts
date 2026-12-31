import { afterAll, afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnRequest, TurnResult } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { AwakeClock } from "../src/server/awake.ts";
import { sse } from "../src/server/sse.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { EventLogs } from "../src/server/events.ts";
import { floorOf } from "../src/server/floor.ts";
import { Ledger } from "../src/server/ledger.ts";
import { controlFile, writeJson } from "../src/server/updatefiles.ts";
import type { LogEvent } from "../src/shared/protocol.ts";
import { elapsedOf, type Job } from "../src/web/model/jobs.ts";
import { rootJobs } from "../src/web/model/queries.ts";
import { applyEvents, EMPTY_TIMELINE } from "../src/web/model/timeline.ts";

const HOUR = 3_600_000;
// 試験そのものが進む分と、時計の刻み1回分より十分に大きく、飛ばす時間より十分に小さい。
const AWAKE = 60_000;

const roots: string[] = [];
afterEach(() => void setSystemTime());
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

// 壁時計だけが進むのは、サーバーが止まっていた間と時計の補正。寝ている間は、2つの時計の差も同じだけ増える。
const jump = (ms: number) => void setSystemTime(new Date(Date.now() + ms));
let asleep = 0;
const readAsleep = () => asleep;
const sleep = (ms: number) => {
  asleep += ms;
  jump(ms);
};

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((resolve) => setImmediate(resolve)).then(() => Bun.sleep(5));
  }
  throw new Error("その状態にならなかった");
}

// 開発の係（親）と実装の係（子）が、release するまで動き続ける。
async function working() {
  const root = mkdtempSync(join(tmpdir(), "cos-awake-"));
  roots.push(root);
  const config: Config = { ...loadConfig({ home: root, space: join(root, "space"), settingsFile: join(root, "config.json"), agentsRoot: join(import.meta.dir, "..") }), camHome: undefined, tracker: undefined, bashGuard: undefined, maxBots: 6 };
  const hold = Promise.withResolvers<void>();
  const listings: string[] = [];
  let started = 0;
  const turn = async (_config: Config, request: TurnRequest): Promise<TurnResult> => {
    const sessionId = request.resume ?? `s-${request.id}`;
    const base = { sessionId, durationMs: 1, rounds: 1, made: [], unread: [] };
    request.onSession?.({ sessionId, agents: [] });
    const tools = (request.desk?.instance as unknown as { _registeredTools: Record<string, { handler: (input: object, extra: object) => Promise<{ content: { text: string }[] }> }> } | undefined)?._registeredTools;
    const use = async (tool: string, input: object = {}) => (await tools![tool]!.handler(input, {})).content[0]!.text;
    const text = request.letters.map((letter) => letter.text).join("\n");
    const paused = Promise.withResolvers<boolean>();
    request.pause?.cut.addEventListener("abort", () => paused.resolve(true), { once: true });
    const wait = () => Promise.race([hold.promise.then(() => false), paused.promise]);
    if (request.bot === "cos") {
      if (text === "頼む") await use("start_bot", { bot: "dev-manager", title: "開発", prompt: "開発" });
      if (text === "いまどう？") listings.push(await use("list_bots"));
      return { ...base, status: "done", text: "済" };
    }
    if (request.bot === "dev-manager" && text === "開発") {
      await use("start_bot", { bot: "implementer", title: "実装", prompt: "実装" });
      return { ...base, status: "done", text: "待っている" };
    }
    if (request.bot === "implementer") {
      started++;
      if (await wait()) return { ...base, status: "done", text: "", paused: true };
    }
    return { ...base, status: "done", text: "できた" };
  };
  floorOf(config).awake = new AwakeClock(readAsleep);
  const manager = new ConversationManager(config, new EventLogs(), { turn, link: async () => ({ state: "none" }) });
  const { id } = manager.create();
  manager.send(id, "頼む");
  await until(() => started === 1 && !manager.get(id)!.replying);
  const ask = async () => {
    manager.send(id, "いまどう？");
    await until(() => !manager.get(id)!.replying);
    return listings.at(-1)!;
  };
  const events = () => manager.log(id).read();
  const finish = async () => {
    hold.resolve();
    await manager.settled(id);
    return events();
  };
  return { config, manager, id, ask, events, finish, restarts: () => started };
}

const jobsIn = (events: LogEvent[]): Job[] => {
  const flat = (job: Job): Job[] => [job, ...job.steps.flatMap((step) => (step.kind === "job" ? flat(step.job) : []))];
  return rootJobs(applyEvents(EMPTY_TIMELINE, events)).flatMap(flat);
};
const elapsed = (events: LogEvent[]) => jobsIn(events).map((job) => elapsedOf(job, Date.now())!);
const durations = (events: LogEvent[]) => events.flatMap((event) => (event.kind === "job_finished" ? [event.durationMs!] : []));

describe("パソコンがスリープしていた時間", () => {
  test("動いている親と子の経過時間にも、終わった後の所要時間にも入らない", async () => {
    const world = await working();
    sleep(2 * HOUR);
    const listing = await world.ask();
    expect(listing).not.toContain("時間");

    const running = elapsed(world.events());
    expect(running).toHaveLength(2);
    for (const ms of running) expect(ms).toBeLessThan(AWAKE);

    const finished = await world.finish();
    expect(durations(finished)).toHaveLength(2);
    for (const ms of durations(finished)) expect(ms).toBeLessThan(AWAKE);
    for (const ms of elapsed(finished)) expect(ms).toBeLessThan(AWAKE);
  });

  test("何度も寝ると、寝た分を足して引く", async () => {
    const world = await working();
    for (let i = 0; i < 3; i++) {
      sleep(1_000_000);
      await world.ask();
    }
    for (const ms of elapsed(world.events())) expect(ms).toBeLessThan(AWAKE);
    for (const ms of durations(await world.finish())) expect(ms).toBeLessThan(AWAKE);
  });

  test("記録を読み直しても同じ。立て直しで閉じる bot の時間にも入らない", async () => {
    const world = await working();
    sleep(2 * HOUR);
    await world.ask();
    const events = JSON.parse(JSON.stringify(world.events())) as LogEvent[];
    for (const ms of elapsed(events)) expect(ms).toBeLessThan(AWAKE);
    const { ranMs } = new Ledger(events);
    expect(ranMs.size).toBe(2);
    for (const ms of ranMs.values()) expect(ms).toBeLessThan(AWAKE);
    await world.finish();
  });

  test("更新で止めて続きから動かした bot も、寝た分を数えない", async () => {
    const world = await working();
    const { config } = world;
    const { gate } = floorOf(config);
    sleep(2 * HOUR);
    writeJson(controlFile(config.home), { id: "x", mode: "pause", until: Date.now() + HOUR });
    gate.graceMs = 0;
    gate.sync(() => world.manager.busy());
    await until(() => !world.manager.busy());
    writeJson(controlFile(config.home), { id: "x", mode: "pause", until: 0 });
    gate.sync(() => false);
    await until(() => world.restarts() === 2);
    for (const ms of durations(await world.finish())) expect(ms).toBeLessThan(AWAKE);
  });

  test("job_slept は、知っていると伝えた画面にだけ流す", async () => {
    const world = await working();
    sleep(2 * HOUR);
    await world.ask();
    const streamed = async (slept: boolean) => {
      const abort = new AbortController();
      const reader = sse(world.manager.log(world.id), "0", abort.signal, false, slept).body!.getReader();
      const decoder = new TextDecoder();
      const total = world.events().length - (slept ? 0 : world.events().filter((event) => event.kind === "job_slept").length);
      let text = "";
      while (text.split("\ndata: {\"").length - 1 < total) text += decoder.decode((await reader.read()).value);
      abort.abort();
      return text;
    };
    expect(await streamed(true)).toContain('"kind":"job_slept"');
    expect(await streamed(false)).not.toContain("job_slept");
    await world.finish();
  });

  test("時計が後ろに飛んでも、負にならない", async () => {
    const world = await working();
    jump(-HOUR);
    await world.ask();
    for (const ms of elapsed(world.events())) expect(ms).toBeGreaterThanOrEqual(0);
    for (const ms of durations(await world.finish())) expect(ms).toBeGreaterThanOrEqual(0);
  });

  test("サーバーが止まっていただけなら、長くても引かない", async () => {
    const world = await working();
    jump(2 * HOUR);
    await world.ask();
    expect(world.events().filter((event) => event.kind === "job_slept")).toEqual([]);
    for (const ms of elapsed(world.events())) expect(ms).toBeGreaterThanOrEqual(2 * HOUR);
    for (const ms of durations(await world.finish())) expect(ms).toBeGreaterThanOrEqual(2 * HOUR);
  });

  test("短いスリープも引く", async () => {
    const world = await working();
    sleep(30 * 60_000);
    jump(AWAKE);
    sleep(30_000);
    await world.ask();
    const slept = world.events().flatMap((event) => (event.kind === "job_slept" ? [event.ms] : []));
    expect(slept.reduce((total, ms) => total + ms, 0)).toBe(2 * (30 * 60_000 + 30_000));
    for (const ms of elapsed(world.events())) expect(ms).toBeLessThan(AWAKE + 10_000);
    await world.finish();
  });
});

describe("スリープを除く時計", () => {
  function watched(read: (() => number | undefined) | null) {
    setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const clock = new AwakeClock(read);
    const slept: number[] = [];
    clock.onSleep((ms) => slept.push(ms));
    const start = clock.now();
    return { clock, slept, passed: () => clock.now() - start };
  }

  test("壁時計が飛んだだけでは引かない", () => {
    const { slept, passed } = watched(readAsleep);
    jump(HOUR);
    expect(passed()).toBe(HOUR);
    expect(slept).toEqual([]);
  });

  test("寝た長さをそのまま引き、1回だけ知らせる", () => {
    const { clock, slept, passed } = watched(readAsleep);
    sleep(30_000);
    expect(passed()).toBe(0);
    clock.tick();
    expect(slept).toEqual([30_000]);
  });

  test("1秒に届かない差は持ち越し、届いたら合計を引く", () => {
    const { slept, passed } = watched(readAsleep);
    sleep(600);
    expect(passed()).toBe(600);
    sleep(600);
    expect(passed()).toBe(0);
    expect(slept).toEqual([1_200]);
  });

  test("2つの時計の読みのずれが正負に揺れても、足し込まない", () => {
    let noise = 0;
    const { slept, passed } = watched(() => noise);
    for (let i = 0; i < 100; i++) {
      noise = i % 2 ? -400 : 400;
      expect(passed()).toBe(0);
    }
    expect(slept).toEqual([]);
  });

  test("ある回だけ時計を読めなければ、次に読めた回で引く", () => {
    let readable = true;
    const { slept, passed } = watched(() => (readable ? asleep : undefined));
    readable = false;
    sleep(HOUR);
    expect(passed()).toBe(HOUR);
    readable = true;
    expect(passed()).toBe(0);
    expect(slept).toEqual([HOUR]);
  });

  test("時計を読めない環境では、引かない", () => {
    const { clock, slept, passed } = watched(null);
    sleep(HOUR);
    expect(passed()).toBe(HOUR);
    expect(slept).toEqual([]);
    expect(clock.measuring).toBe(false);
  });
});
