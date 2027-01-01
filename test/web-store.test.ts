import { afterEach, beforeEach, describe, expect, jest, setSystemTime, test } from "bun:test";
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
  private readonly listeners = new Map<string, (message: { data: string }) => void>();
  addEventListener(kind: string, listener: (message: { data: string }) => void): void {
    this.listeners.set(kind, listener);
  }
  tell(kind: "replay" | "reset" | "ready" | "ping" | "beat" | "drafts", data: unknown = {}): void {
    this.listeners.get(kind)?.({ data: JSON.stringify(data) });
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
  source.tell("replay");
  source.send({ kind: "user", text: "頼む", seq: 1, at });
  source.send({ kind: "run_started", profile: "p", agents: [], seq: 2, at });
  source.tell("ready");
  jest.advanceTimersByTime(50);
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
    again.tell("replay");
    again.tell("reset");
    again.send({ kind: "user", text: "作り直した文", seq: 1, at });
    again.tell("ready");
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

  test.each([
    ["ブラウザが同じ接続をつなぎ直す", 0],
    ["閉じた接続を開き直す", FakeSource.CLOSED],
  ])("%sとき、抜けた前後の書きかけをつながない", async (_name, readyState) => {
    Object.assign(globalThis, { fetch: () => Promise.resolve(Response.json({ id: "c-1", replying: true })) });
    const { store, source } = opened();
    source.send({ kind: "text_delta", delta: "前半", seq: null });
    jest.advanceTimersByTime(50);
    source.readyState = readyState;
    source.onerror?.();
    for (let waited = 0; waited < 5; waited++) {
      await new Promise((done) => process.nextTick(done));
      jest.advanceTimersByTime(1000);
    }
    const again = FakeSource.all.at(-1)!;
    again.readyState = 1;
    again.onopen?.();
    again.tell("replay");
    again.tell("ready");
    again.send({ kind: "text_delta", delta: "後半", seq: null });
    jest.advanceTimersByTime(50);
    expect((store.getSnapshot().timeline.items[1] as RunItem).draft).toBe("後半");
    store.stop();
  });

  const user: StreamEvent = { kind: "user", text: "頼む", seq: 1, at };
  function begun() {
    const store = new ConversationStore("c-1");
    store.start();
    const source = FakeSource.all.at(-1)!;
    source.open();
    return { store, source };
  }

  test("過去の分が分かれて届く間は、途中を出さず、終わりの知らせで全部を出す", () => {
    const { store, source } = begun();
    source.tell("replay");
    source.tell("reset");
    source.send(user);
    jest.advanceTimersByTime(5000);
    expect(store.getSnapshot()).toMatchObject({ loaded: false, waiting: true, timeline: { items: [] } });
    source.send({ kind: "text", text: "返事", seq: 2, at });
    source.tell("ready");
    jest.advanceTimersByTime(50);
    expect(store.getSnapshot()).toMatchObject({ loaded: true, waiting: false });
    expect(store.getSnapshot().timeline.items).toHaveLength(2);
    store.stop();
  });

  test("過去の分の途中で止まったら、届いた所の続きからつなぎ直す", () => {
    const { store, source } = begun();
    source.tell("replay");
    source.send(user);
    jest.advanceTimersByTime(8000);
    expect(FakeSource.all.map(after)).toEqual(["0", "1"]);
    expect(store.getSnapshot().loaded).toBe(false);
    store.stop();
  });

  test("終わりを知らせない古いサーバーでは、届くのが途切れたら出す", () => {
    const { store, source } = begun();
    source.send(user);
    jest.advanceTimersByTime(400);
    source.send({ kind: "text", text: "返事", seq: 2, at });
    jest.advanceTimersByTime(400);
    expect(store.getSnapshot().loaded).toBe(false);
    jest.advanceTimersByTime(200);
    expect(store.getSnapshot()).toMatchObject({ loaded: true, waiting: false });
    store.stop();
  });

  test("古いサーバーで流れ続けていても、3秒で出す", () => {
    const { store, source } = begun();
    source.send(user);
    for (let step = 0; step < 16; step++) {
      jest.advanceTimersByTime(200);
      source.send({ kind: "text_delta", delta: "あ", seq: null });
    }
    expect(store.getSnapshot().loaded).toBe(true);
    store.stop();
  });

  test("閉じた接続の後の確認に返事が無くても、打ち切ってつなぎ直す", async () => {
    Object.assign(globalThis, {
      fetch: (_url: string, init?: RequestInit) => new Promise((_done, fail) => init?.signal?.addEventListener("abort", () => fail(init.signal!.reason))),
    });
    const { store, source } = opened();
    source.readyState = FakeSource.CLOSED;
    source.onerror?.();
    for (let waited = 0; waited < 12; waited++) {
      jest.advanceTimersByTime(1000);
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(FakeSource.all.map(after)).toEqual(["0", "2"]);
    store.stop();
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
    FakeSource.all[2]!.tell("replay");
    FakeSource.all[2]!.tell("ready");
    jest.advanceTimersByTime(200_000);
    expect(FakeSource.all).toHaveLength(3);
    expect(store.getSnapshot().waiting).toBe(false);
    store.stop();
  });

  const answer = (source: FakeSource) => {
    source.open();
    source.tell("ping", 3000);
    source.tell("replay");
    source.tell("ready");
  };
  const draftOf = (store: ConversationStore) => (store.getSnapshot().timeline.items[1] as RunItem).draft;

  test("生存の知らせが来ている間はつなぎ直さず、途切れたら続きからつなぎ直す", () => {
    const { store, source } = opened();
    source.tell("ping", 3000);
    for (let beat = 0; beat < 20; beat++) {
      jest.advanceTimersByTime(3000);
      source.tell("ping", 3000);
    }
    expect(FakeSource.all).toHaveLength(1);
    jest.advanceTimersByTime(8000);
    expect(new Set(FakeSource.all.slice(1).map(after))).toEqual(new Set(["2"]));
    expect(source.readyState).toBe(FakeSource.CLOSED);
    answer(FakeSource.all.at(-1)!);
    jest.advanceTimersByTime(50);
    expect(store.getSnapshot()).toMatchObject({ connection: "open", waiting: false });
    store.stop();
  });

  const beating = () => {
    const started = opened();
    started.source.tell("ping", 3000);
    started.source.tell("beat", 1000);
    started.source.send({ kind: "text_delta", delta: "前半", seq: null });
    jest.advanceTimersByTime(50);
    return started;
  };
  const alive = () => FakeSource.all.filter((source) => source.readyState !== FakeSource.CLOSED);

  function onPage(body: (page: EventTarget & { visibilityState: string }, network: EventTarget) => void | Promise<void>) {
    return async () => {
      const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
      const network = new EventTarget();
      const kept = { document: globalThis.document, add: globalThis.addEventListener, remove: globalThis.removeEventListener };
      Object.assign(globalThis, {
        document: page,
        addEventListener: network.addEventListener.bind(network),
        removeEventListener: network.removeEventListener.bind(network),
      });
      try {
        await body(page, network);
      } finally {
        Object.assign(globalThis, { document: kept.document, addEventListener: kept.add, removeEventListener: kept.remove });
      }
    };
  }
  const comeBack = (page: EventTarget, network: EventTarget) => {
    page.dispatchEvent(new Event("visibilitychange"));
    network.dispatchEvent(new Event("online"));
  };

  test("知らせが2回届かなければ、今の接続を残したまま別の接続を足し、答えた方へ表示を変えずに移る", () => {
    const { store, source } = beating();
    const seen = new Set<string>();
    store.subscribe(() => seen.add(`${store.getSnapshot().connection}:${draftOf(store)}`));
    jest.advanceTimersByTime(1900);
    expect(FakeSource.all).toHaveLength(1);
    jest.advanceTimersByTime(100);
    expect(FakeSource.all.map(after)).toEqual(["0", "2"]);
    jest.advanceTimersByTime(300);
    expect(FakeSource.all).toHaveLength(3);
    expect(source.readyState).not.toBe(FakeSource.CLOSED);
    const answered = FakeSource.all[2]!;
    answered.open();
    answered.tell("ping", 3000);
    answered.tell("beat", 1000);
    jest.advanceTimersByTime(50);
    answered.tell("replay");
    answered.tell("drafts", [{ text: "前半中ほど" }]);
    answered.tell("ready");
    jest.advanceTimersByTime(50);
    expect(alive()).toEqual([answered]);
    expect([...seen].filter((state) => state !== "open:前半" && state !== "open:前半中ほど")).toEqual([]);
    expect(draftOf(store)).toBe("前半中ほど");
    store.stop();
    expect(alive()).toEqual([]);
  });

  test("確かめている間に今の接続から届いたら、足した接続を閉じて、そのまま使う", () => {
    const { store, source } = beating();
    jest.advanceTimersByTime(3000);
    expect(FakeSource.all.length).toBeGreaterThan(1);
    source.tell("beat", 1000);
    jest.advanceTimersByTime(50);
    expect(alive()).toEqual([source]);
    expect(store.getSnapshot().connection).toBe("open");
    expect(draftOf(store)).toBe("前半");
    store.stop();
  });

  test("どれも答えなければ、7.5秒で切れたとみなし、接続は2本までで入れ替える", () => {
    const { store, source } = beating();
    jest.advanceTimersByTime(7400);
    expect(store.getSnapshot().connection).toBe("open");
    expect(source.readyState).not.toBe(FakeSource.CLOSED);
    expect(alive()).toHaveLength(2);
    jest.advanceTimersByTime(100);
    expect(source.readyState).toBe(FakeSource.CLOSED);
    expect(draftOf(store)).toBe("");
    jest.advanceTimersByTime(5000);
    expect(store.getSnapshot().connection).toBe("lost");
    expect(alive()).toHaveLength(2);
    const made = FakeSource.all.length;
    jest.advanceTimersByTime(600_000);
    expect(FakeSource.all.length - made).toBeLessThan(100);
    expect(alive()).toHaveLength(2);
    store.stop();
    expect(alive()).toEqual([]);
  });

  const watchAlive = (ms: number) => {
    let most = 0;
    for (let waited = 0; waited < ms; waited += 100) {
      jest.advanceTimersByTime(100);
      most = Math.max(most, alive().length);
    }
    return most;
  };

  test(
    "長く黙っても、新しい接続を3秒より空けず、戻った後は先に答えた接続へ移る",
    onPage(() => {
      const { store } = beating();
      jest.advanceTimersByTime(40_000);
      const made = FakeSource.all.length;
      jest.advanceTimersByTime(3000);
      expect(FakeSource.all.length).toBeGreaterThan(made);
      const answered = alive().at(-1)!;
      answer(answered);
      jest.advanceTimersByTime(50);
      expect(alive()).toEqual([answered]);
      store.stop();
    }),
  );

  test(
    "返事の遅い経路のために、切れた後の接続の1本は8秒待つ",
    onPage(() => {
      const { store } = beating();
      jest.advanceTimersByTime(11_000);
      const [slow] = alive();
      jest.advanceTimersByTime(5000);
      expect(slow!.readyState).not.toBe(FakeSource.CLOSED);
      answer(slow!);
      jest.advanceTimersByTime(50);
      expect(alive()).toEqual([slow!]);
      store.stop();
    }),
  );

  test.each([2, 3])(
    "隠れたタブが%i個黙っても、接続はタブの数を超えない",
    (tabs) =>
      onPage((page) => {
        page.visibilityState = "hidden";
        const stores = Array.from({ length: tabs }, () => new ConversationStore("c-1"));
        for (const store of stores) store.start();
        for (const source of FakeSource.all) {
          source.open();
          source.tell("beat", 1000);
          source.tell("replay");
          source.tell("ready");
        }
        expect(watchAlive(70_000)).toBe(tabs);
        const made = FakeSource.all.length;
        jest.advanceTimersByTime(16_000);
        expect(FakeSource.all.length).toBeGreaterThan(made);
        for (const store of stores) store.stop();
      })(),
  );

  test(
    "隠れたタブは、返事の無い接続を8秒より長く握らず、見えたらすぐ足す",
    onPage((page, network) => {
      page.visibilityState = "hidden";
      const { store } = beating();
      jest.advanceTimersByTime(60_000);
      for (let waited = 0; waited < 40_000 && alive().length === 0; waited += 100) jest.advanceTimersByTime(100);
      const [held] = alive();
      jest.advanceTimersByTime(8000);
      expect(held!.readyState).toBe(FakeSource.CLOSED);
      page.visibilityState = "visible";
      const made = FakeSource.all.length;
      comeBack(page, network);
      expect(FakeSource.all).toHaveLength(made + 1);
      store.stop();
    }),
  );

  test("移った直後に何も届かなければ、切れたとみなして確かめ直す", () => {
    const { store } = beating();
    jest.advanceTimersByTime(2000);
    const moved = FakeSource.all.at(-1)!;
    moved.open();
    jest.advanceTimersByTime(7500);
    expect(moved.readyState).toBe(FakeSource.CLOSED);
    expect(alive().length).toBeGreaterThan(0);
    store.stop();
  });

  test("黙った接続が何本も残っていても、疑ってから0.9秒で4本目を張る", () => {
    const { store } = beating();
    jest.advanceTimersByTime(2900);
    expect(FakeSource.all).toHaveLength(5);
    expect(alive()).toHaveLength(2);
    store.stop();
  });

  test("移った先に書きかけが無ければ、過去の分が届き終わった時に消す", () => {
    const { store } = beating();
    jest.advanceTimersByTime(2000);
    answer(FakeSource.all.at(-1)!);
    jest.advanceTimersByTime(50);
    expect(draftOf(store)).toBe("");
    store.stop();
  });

  test(
    "返事待ちが伸びている間に画面と回線が戻ったら、待たずに1本足し、続けて戻っても足さない",
    onPage((page, network) => {
      const store = new ConversationStore("c-1");
      store.start();
      jest.advanceTimersByTime(8000 + 2000);
      expect(FakeSource.all).toHaveLength(2);
      comeBack(page, network);
      comeBack(page, network);
      expect(FakeSource.all).toHaveLength(3);
      answer(FakeSource.all[2]!);
      jest.advanceTimersByTime(50);
      expect(alive()).toEqual([FakeSource.all[2]!]);
      expect(store.getSnapshot()).toMatchObject({ connection: "open", loaded: true, waiting: false });
      store.stop();
    }),
  );

  test(
    "ブラウザ任せのつなぎ直しの間に回線が戻ったら、待たずに足す",
    onPage((page, network) => {
      const { store, source } = beating();
      source.readyState = 0;
      source.onerror?.();
      jest.advanceTimersByTime(1100);
      expect(FakeSource.all).toHaveLength(1);
      comeBack(page, network);
      expect(FakeSource.all.map(after)).toEqual(["0", "2"]);
      store.stop();
    }),
  );

  test(
    "閉じた接続の確認を待つ間に回線が戻ったら、待たずにつなぐ",
    onPage((page, network) => {
      const { store, source } = beating();
      jest.advanceTimersByTime(1100);
      source.readyState = FakeSource.CLOSED;
      source.onerror?.();
      expect(FakeSource.all).toHaveLength(1);
      comeBack(page, network);
      expect(FakeSource.all.map(after)).toEqual(["0", "2"]);
      answer(FakeSource.all[1]!);
      jest.advanceTimersByTime(4000);
      expect(store.getSnapshot().connection).toBe("open");
      expect(FakeSource.all).toHaveLength(2);
      store.stop();
    }),
  );

  test(
    "過去の分が流れている最中の接続は、画面に戻っても足さない",
    onPage((page, network) => {
      const store = new ConversationStore("c-1");
      store.start();
      const source = FakeSource.all[0]!;
      source.open();
      source.tell("beat", 1000);
      source.tell("replay");
      jest.advanceTimersByTime(1100);
      source.send(user);
      comeBack(page, network);
      expect(FakeSource.all).toEqual([source]);
      store.stop();
    }),
  );

  test(
    "生きている接続は、画面に戻っても回線が戻っても、足しも切りもしない",
    onPage((page, network) => {
      const { store, source } = beating();
      jest.advanceTimersByTime(1000);
      comeBack(page, network);
      expect(FakeSource.all).toEqual([source]);
      expect(source.readyState).toBe(1);
      store.stop();
    }),
  );

  test("閉じた接続に掛けた見張りは、つなぎ直した接続を閉じない", async () => {
    Object.assign(globalThis, { fetch: () => Promise.resolve(Response.json({ id: "c-1", replying: true })) });
    const { store, source } = opened();
    source.tell("ping", 3000);
    jest.advanceTimersByTime(2000);
    source.readyState = FakeSource.CLOSED;
    source.onerror?.();
    for (let waited = 0; waited < 5; waited++) {
      await new Promise((done) => process.nextTick(done));
      jest.advanceTimersByTime(1000);
    }
    expect(FakeSource.all).toHaveLength(2);
    jest.advanceTimersByTime(4000);
    expect(FakeSource.all).toHaveLength(2);
    store.stop();
  });

  test("生存の知らせを送らない古いサーバーでは、黙っていてもつなぎ直さない", () => {
    const { store } = opened();
    jest.advanceTimersByTime(600_000);
    expect(FakeSource.all).toHaveLength(1);
    store.stop();
  });

  test.each([
    ["画面に戻った", "visibilitychange", true],
    ["回線が戻った", "online", false],
  ])("%sとき、しばらく何も届いていなければ、すぐつなぎ直す", (_name, kind, onDocument) => {
    const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
    const network = new EventTarget();
    const kept = { document: globalThis.document, add: globalThis.addEventListener, remove: globalThis.removeEventListener };
    Object.assign(globalThis, {
      document: page,
      addEventListener: network.addEventListener.bind(network),
      removeEventListener: network.removeEventListener.bind(network),
    });
    try {
      const { store, source } = opened();
      source.tell("ping", 3000);
      const target = onDocument ? page : network;
      if (onDocument) {
        target.dispatchEvent(new Event(kind));
        expect(FakeSource.all).toHaveLength(1);
      }
      setSystemTime(Date.now() + 60_000);
      target.dispatchEvent(new Event(kind));
      expect(FakeSource.all.map(after)).toEqual(["0", "2"]);
      store.stop();
      answer(source);
      target.dispatchEvent(new Event(kind));
      expect(FakeSource.all).toHaveLength(2);
    } finally {
      setSystemTime();
      Object.assign(globalThis, { document: kept.document, addEventListener: kept.add, removeEventListener: kept.remove });
    }
  });

  test("つなぎ直すと、サーバーが持つ途中までの本文に置き換え、続きを足す", () => {
    const { store, source } = opened();
    source.send({ kind: "text_delta", delta: "前半", seq: null });
    source.onerror?.();
    source.open();
    source.tell("replay");
    source.tell("drafts", [{ text: "前半中ほど" }]);
    source.tell("ready");
    source.send({ kind: "text_delta", delta: "後半", seq: null });
    jest.advanceTimersByTime(50);
    expect(draftOf(store)).toBe("前半中ほど後半");
    source.tell("drafts", [{ text: "置き換え" }]);
    jest.advanceTimersByTime(50);
    expect(draftOf(store)).toBe("置き換え");
    store.stop();
  });
});
