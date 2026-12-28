import { afterEach, expect, test } from "bun:test";
import { relay } from "../src/site/lib/relay.ts";
import { api, ApiError, connectionProblem } from "../src/web/lib/api.ts";
import { Outbox } from "../src/web/model/outbox.ts";
import { ConversationStore } from "../src/web/model/store.ts";

const realFetch = globalThis.fetch;
const realSource = globalThis.EventSource;
afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.EventSource = realSource;
});

const respond = (response: () => Response | Promise<Response>) => {
  globalThis.fetch = (async () => response()) as unknown as typeof fetch;
};
const failure = () => api.send("c-1", "m-1", "一").then(() => undefined, (reason: unknown) => reason);

test("手前の中継の失敗と、途中で切れた返事は、同じ ID で送り直せる失敗にする", async () => {
  for (const status of [502, 504, 524]) {
    respond(() => new Response("<html>", { status }));
    expect(connectionProblem(await failure())).toBe("unreachable");
  }
  respond(() => new Response('{"accepted":', { status: 202 }));
  expect(connectionProblem(await failure())).toBe("unreachable");
  respond(() => {
    throw new DOMException("時間切れ", "TimeoutError");
  });
  expect(connectionProblem(await failure())).toBe("unreachable");
  expect(connectionProblem(new ApiError(503, "モデルを選べなかった"))).toBeUndefined();
});

test("送り終わるまでは、ページを閉じる前に確かめさせる", async () => {
  const held: boolean[] = [];
  const done = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<void>();
  const outbox = new Outbox({
    createId: () => "m-1",
    send: () => sent.promise,
    isRetryable: () => false,
    isRecorded: () => false,
    wait: () => Promise.resolve(),
    onChange: () => {},
    onDrained: () => done.resolve(),
    onFailed: () => {},
    hold: (holding) => held.push(holding),
  });
  outbox.enqueue("一");
  expect(held).toEqual([true]);
  sent.resolve();
  await done.promise;
  expect(held).toEqual([true, false]);
});

test("サーバーが始めから流し直すと言ったら、画面は前に持っていた分を捨てる", async () => {
  class Source {
    static last: Source;
    static CLOSED = 2;
    readyState = 1;
    onopen?: () => void;
    onerror?: () => void;
    onmessage?: (message: { data: string }) => void;
    listeners: Record<string, () => void> = {};
    constructor() {
      Source.last = this;
    }
    addEventListener(name: string, listener: () => void) {
      this.listeners[name] = listener;
    }
    close() {}
  }
  globalThis.EventSource = Source as unknown as typeof EventSource;
  respond(() => Response.json({ running: true, replying: true }));
  const store = new ConversationStore("c-1");
  store.start();
  const say = (seq: number, text: string) => Source.last.onmessage!({ data: JSON.stringify({ kind: "user", text, seq, at: "2026-12-28T00:00:00.000Z" }) });
  const texts = () => store.getSnapshot().timeline.items.flatMap((item) => (item.kind === "user" ? [item.text] : []));
  Source.last.onopen!();
  say(1, "古い一");
  say(2, "古い二");
  await Bun.sleep(60);
  expect(texts()).toEqual(["古い一", "古い二"]);
  Source.last.listeners.reset!();
  say(1, "作り直した一");
  await Bun.sleep(60);
  expect(texts()).toEqual(["作り直した一"]);
  store.stop();
});

test("中継先の設定が URL でなくても、つながらないとして返す", async () => {
  const response = await relay(new Request("https://site.example/api/state"), { apiOrigin: "api.example", clientId: "a", clientSecret: "b" });
  expect(response.status).toBe(503);
});
