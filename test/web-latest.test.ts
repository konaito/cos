import { describe, expect, test } from "bun:test";
import { Latest } from "../src/web/lib/latest.ts";
import { parseConversations } from "../src/web/lib/remembered.ts";

function setup() {
  let clock = 0;
  const got: unknown[] = [];
  const asked: { signal: AbortSignal; answer: (value: string) => void; fail: (reason: Error) => void }[] = [];
  const latest = new Latest<string>((value) => got.push(value), (reason) => got.push(reason), () => clock);
  const load = (signal: AbortSignal) => new Promise<string>((answer, fail) => asked.push({ signal, answer, fail }));
  return { latest, load, asked, got, at: (ms: number) => (clock = ms), settle: () => Bun.sleep(0) };
}

describe("読み直す値", () => {
  test("返事が更新の間隔より遅くても、値が届く", async () => {
    const { latest, load, asked, got, settle } = setup();
    latest.start(load);
    latest.poll(load);
    expect(asked[0]!.signal.aborted).toBe(false);
    asked[0]!.answer("1回目");
    await settle();
    expect(got).toEqual(["1回目"]);
  });

  test("新しい返事の後に来た古い返事は使わない", async () => {
    const { latest, load, asked, got, settle } = setup();
    latest.start(load);
    latest.start(load);
    asked[1]!.answer("新しい");
    await settle();
    expect(asked[0]!.signal.aborted).toBe(true);
    asked[0]!.answer("古い");
    await settle();
    expect(got).toEqual(["新しい"]);
  });

  test("返事の無い要求は2つまで。時間が経った物は捨てて頼み直す", () => {
    const { latest, load, asked, at } = setup();
    latest.start(load);
    for (const time of [4000, 8000, 12_000]) {
      at(time);
      latest.poll(load);
    }
    expect(asked).toHaveLength(2);
    at(20_000);
    latest.poll(load);
    expect(asked).toHaveLength(3);
    expect(asked.map(({ signal }) => signal.aborted)).toEqual([true, false, false]);
  });

  test("失敗は知らせ、止めた後は何も渡さない", async () => {
    const { latest, load, asked, got, settle } = setup();
    latest.start(load);
    asked[0]!.fail(new Error("落ちた"));
    await settle();
    expect(got).toEqual([new Error("落ちた")]);
    latest.start(load);
    latest.stop();
    asked[1]!.answer("遅い");
    await settle();
    expect(got).toHaveLength(1);
  });
});

describe("前回の会話の一覧", () => {
  const summary = { id: "c-1", title: "題", createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z", running: true, replying: true };

  test("動いている印は、前回の値を使わない", () => {
    expect(parseConversations([summary])).toEqual([{ ...summary, running: false, replying: false }]);
  });

  test.each([null, {}, [null], [{ id: "c-1" }], [{ ...summary, updatedAt: "いつか" }]])("形の違う値は使わない（%#）", (value) => {
    expect(parseConversations(value)).toBeUndefined();
  });
});
