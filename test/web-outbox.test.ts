import { describe, expect, test } from "bun:test";
import { joinDraft, Outbox } from "../src/web/model/outbox.ts";
import type { QueuedMessage } from "../src/web/model/timeline.ts";

class Offline extends Error {}

function setup(send: (message: QueuedMessage) => Promise<void>, recorded = new Set<string>()) {
  let id = 0;
  let shown: readonly QueuedMessage[] = [];
  let finish = () => {};
  const failed: string[] = [];
  const outbox = new Outbox({
    createId: () => `m${++id}`,
    send,
    isRetryable: (reason) => reason instanceof Offline,
    isRecorded: (messageId) => recorded.has(messageId),
    wait: () => Promise.resolve(),
    onChange: (messages) => (shown = messages),
    onDrained: () => finish(),
    onFailed: (text) => failed.push(text),
  });
  const drained = () => new Promise<void>((resolve) => (finish = resolve));
  return { outbox, failed, drained, texts: () => shown.map((message) => message.text) };
}

describe("送っている途中の文", () => {
  test("続けて送っても、前の1通が届いてから次を送る", async () => {
    const log: string[] = [];
    const { outbox, drained, texts } = setup(async ({ text }) => {
      log.push(`始 ${text}`);
      await Bun.sleep(text === "1" ? 20 : 1);
      log.push(`終 ${text}`);
    });
    const done = drained();
    for (const text of ["1", "2", "3"]) outbox.enqueue(text);
    expect(texts()).toEqual(["1", "2", "3"]);
    await done;
    expect(log).toEqual(["始 1", "終 1", "始 2", "終 2", "始 3", "終 3"]);
  });

  test("通信が切れたら、同じ ID で送り直す", async () => {
    const ids: string[] = [];
    const { outbox, drained, failed } = setup(async ({ messageId }) => {
      ids.push(messageId);
      if (ids.length < 3) throw new Offline();
    });
    const done = drained();
    outbox.enqueue("a");
    await done;
    expect(ids).toEqual(["m1", "m1", "m1"]);
    expect(failed).toEqual([]);
  });

  test("届かなかったら、後の文もまとめて戻す。同じ文の送り直しは同じ ID を使う", async () => {
    const ids: string[] = [];
    let online = false;
    const { outbox, drained, failed, texts } = setup(async ({ messageId }) => {
      ids.push(messageId);
      if (!online) throw new Offline();
    });
    let done = drained();
    outbox.enqueue("a");
    outbox.enqueue("b");
    await done;
    expect(failed).toEqual(["a\nb"]);
    expect(texts()).toEqual([]);
    online = true;
    done = drained();
    outbox.enqueue("a");
    await done;
    expect(ids.at(-1)).toBe("m1");
  });

  test("サーバーが断った文は送り直さない", async () => {
    let count = 0;
    const { outbox, drained, failed } = setup(async () => {
      count++;
      throw new Error("断られた");
    });
    const done = drained();
    outbox.enqueue("a");
    await done;
    expect([count, failed]).toEqual([1, ["a"]]);
  });

  test("返事だけが失われ、記録に載っている文は、失敗にしない", async () => {
    const recorded = new Set<string>();
    const { outbox, drained, failed } = setup(async ({ messageId }) => {
      recorded.add(messageId);
      throw new Offline();
    }, recorded);
    const done = drained();
    outbox.enqueue("a");
    await done;
    expect(failed).toEqual([]);
  });

  test("まだ送っていない文は、サーバーに聞かずに取り下げる", async () => {
    const sent: string[] = [];
    const { outbox, drained, texts } = setup(async ({ text }) => {
      sent.push(text);
      await Bun.sleep(5);
    });
    const done = drained();
    outbox.enqueue("a");
    outbox.enqueue("b");
    expect(await outbox.withdraw("m2")).toBe(true);
    expect(await outbox.withdraw("m1")).toBe(false);
    expect(texts()).toEqual(["a"]);
    await done;
    expect(sent).toEqual(["a"]);
  });
});

test("入力欄に戻す文は、書きかけの前に置く", () => {
  expect(joinDraft("戻す", " ")).toBe("戻す");
  expect(joinDraft("戻す", "書きかけ")).toBe("戻す\n書きかけ");
});
