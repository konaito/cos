import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { api } from "../src/web/lib/api.ts";
import { Latest } from "../src/web/lib/latest.ts";

const TIMEOUT_MS = 30;
const AFTER_TIMEOUT_MS = 100;

const realFetch = globalThis.fetch;
const realTimeout = AbortSignal.timeout.bind(AbortSignal);
let limits: number[];
let asked: { path: string; signal: AbortSignal | undefined; answer: (body: unknown, status?: number) => void }[];
let timeout: { mockRestore: () => void };
let running: Latest<unknown>[];

beforeEach(() => {
  limits = [];
  asked = [];
  running = [];
  timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    limits.push(ms);
    return realTimeout(TIMEOUT_MS);
  });
  globalThis.fetch = ((path: string, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init?.signal ?? undefined;
      signal?.addEventListener("abort", () => reject(signal.reason));
      asked.push({ path, signal, answer: (body, status = 200) => resolve(Response.json(body, { status })) });
    })) as typeof fetch;
});

afterEach(() => {
  running.forEach((latest) => latest.stop());
  timeout.mockRestore();
  globalThis.fetch = realFetch;
});

function watch(load: (signal: AbortSignal) => Promise<unknown>) {
  const values: unknown[] = [];
  const failures: unknown[] = [];
  const latest = new Latest<unknown>((value) => values.push(value), (reason) => failures.push(reason), Date.now, true);
  running.push(latest);
  return { values, failures, start: () => latest.start(load), poll: () => latest.poll(load), stop: () => latest.stop() };
}

const settle = () => Bun.sleep(5);

const reads = [
  ["/api/conversations", api.conversations],
  ["/api/permits", api.permits],
  ["/api/attention", api.attention],
  ["/api/bots", api.bots],
] as const;

describe.each(reads)("%s の取得", (path, load) => {
  test("返らなければ10秒で打ち切り、次の回で取り直せる", async () => {
    const { values, failures, start, poll } = watch(load);
    start();
    await Bun.sleep(AFTER_TIMEOUT_MS);
    expect(limits).toEqual([10_000]);
    expect(asked[0]!.signal?.aborted).toBe(true);
    poll();
    expect(asked.map((request) => request.path)).toEqual([path, path]);
    asked[1]!.answer([]);
    await settle();
    expect(values).toEqual([[]]);
    expect(failures).toEqual([]);
  });

  test("返る前は、次の回も読み直しの頼みも重ねない", () => {
    const { start, poll } = watch(load);
    start();
    poll();
    start();
    start();
    expect(asked).toHaveLength(1);
  });

  test("打ち切りは知らせず、前の値を残す", async () => {
    const { values, failures, start, poll } = watch(load);
    start();
    asked[0]!.answer([]);
    await settle();
    poll();
    await Bun.sleep(AFTER_TIMEOUT_MS);
    expect(values).toEqual([[]]);
    expect(failures).toEqual([]);
  });
});

describe("取得の最中に頼まれた読み直し", () => {
  test("返事の後に1回だけ取り直す", async () => {
    const { values, start } = watch(api.permits);
    start();
    start();
    start();
    asked[0]!.answer(["前"]);
    await settle();
    expect(asked).toHaveLength(2);
    asked[1]!.answer(["後"]);
    await settle();
    expect(asked).toHaveLength(2);
    expect(values).toEqual([["前"], ["後"]]);
  });

  test("失敗は知らせてから取り直す", async () => {
    const { failures, start } = watch(api.permits);
    start();
    start();
    asked[0]!.answer({ error: "落ちた" }, 500);
    await settle();
    expect(failures).toHaveLength(1);
    expect(asked).toHaveLength(2);
  });

  test("打ち切った直後には取り直さず、次の回に任せる", async () => {
    const { start, poll } = watch(api.permits);
    start();
    start();
    await Bun.sleep(AFTER_TIMEOUT_MS);
    expect(asked).toHaveLength(1);
    poll();
    expect(asked).toHaveLength(2);
  });

  test("止めた後は取り直さない", async () => {
    const { start, stop } = watch(api.permits);
    start();
    start();
    stop();
    await settle();
    expect(asked).toHaveLength(1);
  });

  test("止めて始め直した後の頼みは、止める前の取得に消されない", async () => {
    const { start, stop } = watch(api.permits);
    start();
    stop();
    start();
    start();
    await settle();
    asked[1]!.answer([]);
    await settle();
    expect(asked).toHaveLength(3);
  });
});

test("会話を開く取得には、時間切れを掛けない", () => {
  void api.conversation("c-1");
  expect(limits).toEqual([]);
});
