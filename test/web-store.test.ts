import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import type { StreamEvent } from "../src/shared/protocol.ts";
import { ConversationStore } from "../src/web/model/store.ts";
import type { RunItem } from "../src/web/model/timeline.ts";

class FakeSource {
  static readonly CLOSED = 2;
  static all: FakeSource[] = [];
  readyState = 0;
  onopen?: () => void;
  onerror?: () => void;
  onmessage?: (message: { data: string; lastEventId: string }) => void;
  constructor(readonly url: string) {
    FakeSource.all.push(this);
  }
  private resets: (() => void)[] = [];
  addEventListener(_kind: string, listener: () => void): void {
    this.resets.push(listener);
  }
  reset(): void {
    for (const listener of this.resets) listener();
  }
  close(): void {
    this.readyState = 2;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  send(event: StreamEvent, lastEventId = event.seq === null ? "" : String(event.seq)): void {
    this.onmessage?.({ data: JSON.stringify(event), lastEventId });
  }
}

const at = "2026-12-28T00:00:00.000Z";
const original = { EventSource: globalThis.EventSource, fetch: globalThis.fetch };
const after = (source: FakeSource) => new URL(source.url, "http://x").searchParams.get("after");

beforeEach(() => {
  jest.useFakeTimers();
  FakeSource.all = [];
  Object.assign(globalThis, { EventSource: FakeSource, fetch: () => new Promise(() => undefined) });
});
afterEach(() => {
  jest.useRealTimers();
  Object.assign(globalThis, original);
});

function opened() {
  const store = new ConversationStore("c-1");
  store.start();
  const source = FakeSource.all[0]!;
  source.open();
  source.send({ kind: "user", text: "頼む", seq: 1, at });
  source.send({ kind: "run_started", profile: "p", agents: [], seq: 2, at });
  return { store, source };
}

describe("会話の流れ", () => {
  test("離れて戻ると、前の中身のまま、続きだけを頼む", () => {
    const { store } = opened();
    store.stop();
    expect(store.getSnapshot()).toMatchObject({ loaded: true, connection: "connecting" });
    expect(store.getSnapshot().timeline.items).toHaveLength(2);
    store.start();
    expect(FakeSource.all.map(after)).toEqual(["0", "2"]);
    expect(store.getSnapshot()).toMatchObject({ loaded: true, waiting: true });
    store.stop();
  });

  test("続きの位置は、サーバーが付けた印をそのまま返す", () => {
    const { store, source } = opened();
    source.send({ kind: "text", text: "a", seq: 3, at }, `3:${at}`);
    store.stop();
    store.start();
    expect(after(FakeSource.all[1]!)).toBe(`3:${at}`);
    store.stop();
  });

  test("戻った先の控えが作り直されていたら、前の中身を捨てて流し直した分を出す", () => {
    const { store } = opened();
    store.stop();
    store.start();
    const again = FakeSource.all[1]!;
    again.open();
    again.reset();
    again.send({ kind: "user", text: "作り直した文", seq: 1, at });
    jest.advanceTimersByTime(50);
    expect(store.getSnapshot().timeline.items).toMatchObject([{ kind: "user", text: "作り直した文" }, { kind: "run" }]);
    store.stop();
    store.start();
    expect(after(FakeSource.all[2]!)).toBe("1");
    store.stop();
  });

  test("離れるときに書きかけの文を捨て、抜けた前後をつながない", () => {
    const { store, source } = opened();
    source.send({ kind: "text_delta", delta: "前半", seq: null });
    jest.advanceTimersByTime(50);
    expect((store.getSnapshot().timeline.items[1] as RunItem).draft).toBe("前半");
    store.stop();
    expect((store.getSnapshot().timeline.items[1] as RunItem).draft).toBe("");
  });

  test("何も届かないうちに離れたら、読み終えたことにしない", () => {
    const store = new ConversationStore("c-1");
    store.start();
    FakeSource.all[0]!.open();
    store.stop();
    expect(store.getSnapshot().loaded).toBe(false);
  });

  test("返事の無い接続は、間隔を倍に伸ばしながらつなぎ直す", () => {
    const store = new ConversationStore("c-1");
    store.start();
    expect(store.getSnapshot().waiting).toBe(true);
    jest.advanceTimersByTime(8000);
    expect(FakeSource.all).toHaveLength(2);
    expect(FakeSource.all[0]!.readyState).toBe(2);
    jest.advanceTimersByTime(15_000);
    expect(FakeSource.all).toHaveLength(2);
    jest.advanceTimersByTime(1000);
    expect(FakeSource.all).toHaveLength(3);
    FakeSource.all[2]!.open();
    jest.advanceTimersByTime(200_000);
    expect(FakeSource.all).toHaveLength(3);
    expect(store.getSnapshot().waiting).toBe(false);
    store.stop();
  });
});
