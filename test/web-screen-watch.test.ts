import { afterEach, beforeEach, expect, test } from "bun:test";
import { watchScreen } from "../src/web/app/useScreenUpdate.ts";

const TIMEOUT_MS = 30;
const AFTER_TIMEOUT_MS = 100;
const newer = '<script type="module" src="/assets/index-b.js"></script>';

const real = { fetch: globalThis.fetch, document: globalThis.document, window: globalThis.window };
let asked: string[];
let stalled: Set<string>;
let behind: boolean[];
let look: () => void;
let stop: () => void;

const hang = (signal: AbortSignal | null | undefined) => new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));

beforeEach(() => {
  asked = [];
  stalled = new Set();
  behind = [];
  look = () => {};
  stop = () => {};
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    asked.push(input);
    if (stalled.has(input)) return hang(init?.signal);
    return input === "/" ? new Response(newer) : Response.json({});
  }) as typeof fetch;
  globalThis.document = {
    visibilityState: "visible",
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (_: string, listener: () => void) => void (look = listener),
    removeEventListener: () => {},
  } as unknown as Document;
  globalThis.window = { dispatchEvent: () => true, getSelection: () => null } as unknown as Window & typeof globalThis;
});

afterEach(() => {
  stop();
  Object.assign(globalThis, real);
});

const start = () => void (stop = watchScreen("/assets/index-a.js", (value) => behind.push(value), TIMEOUT_MS));

for (const path of ["/", "/api/state"]) {
  test(`${path} が返らなければ打ち切り、次の回で新しい版に気づく`, async () => {
    stalled.add(path);
    start();
    await Bun.sleep(AFTER_TIMEOUT_MS);
    expect(behind).toEqual([]);
    stalled.clear();
    asked.length = 0;
    look();
    await Bun.sleep(10);
    expect(asked).toEqual(["/", "/api/state"]);
    expect(behind).toEqual([true]);
  });

  test(`${path} が返る前は、次の確認を重ねない`, async () => {
    stalled.add(path);
    start();
    await Bun.sleep(5);
    const first = asked.length;
    look();
    look();
    await Bun.sleep(5);
    expect(asked.length).toBe(first);
  });
}

test("打ち切りは、取得に時間切れの合図を渡して行う", async () => {
  const signals: Array<AbortSignal | null | undefined> = [];
  const answer = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) => (signals.push(init?.signal), answer(input, init))) as typeof fetch;
  start();
  await Bun.sleep(AFTER_TIMEOUT_MS);
  expect(signals.map((signal) => signal?.aborted)).toEqual([true, true]);
});
