import { describe, expect, test } from "bun:test";
import type { StreamEvent } from "../src/shared/protocol.ts";
import { Outbox, type OutboxMessage } from "../src/web/model/outbox.ts";
import { placeMessages } from "../src/web/model/sending.ts";
import { convertItem } from "../src/web/model/thread.ts";
import { applyEvents, EMPTY_TIMELINE, type Timeline, type UserItem } from "../src/web/model/timeline.ts";

const AT = "2026-01-01T00:00:00.000Z";
const IMAGE = "data:image/png;base64,AAAA";

type Body = { [K in StreamEvent["kind"]]: Omit<Extract<StreamEvent, { kind: K }>, "seq" | "at"> }[StreamEvent["kind"]];
const timelineOf = (...events: Body[]): Timeline => applyEvents(EMPTY_TIMELINE, events.map((event, index) => ({ ...event, seq: index + 1, at: AT }) as StreamEvent));

const queued = (messageId: string): Body => ({ kind: "user_queued", messageId, text: messageId });
const handed = (messageId: string): Body => ({ kind: "user", messageId, text: messageId });
const sent = (messageId: string, extra: Partial<OutboxMessage> = {}): OutboxMessage => ({ messageId, text: messageId, ...extra });

const shown = (timeline: Timeline, messages: OutboxMessage[]) => {
  const { bubble, rows } = placeMessages(timeline, messages);
  return { bubble: bubble?.messageId, rows: rows.map((row) => `${row.messageId}:${row.sending ? "送信中" : "待ち"}`) };
};

describe("送った文の出し場所", () => {
  test("返事が無ければ、画像と一緒に会話の末尾に送信中で出す", () => {
    const { bubble, rows } = placeMessages(EMPTY_TIMELINE, [sent("a", { text: "", images: [IMAGE, IMAGE] })]);
    expect(bubble).toMatchObject({ kind: "user", text: "", images: [IMAGE, IMAGE], sending: true });
    expect(rows).toEqual([]);
  });

  test("記録が待ちだけの間と、送り終わって記録がまだの間も、同じ場所に出し続ける", () => {
    expect(shown(timelineOf(queued("a")), [sent("a")])).toEqual({ bubble: "a", rows: [] });
    expect(shown(EMPTY_TIMELINE, [sent("a", { delivered: true })])).toEqual({ bubble: "a", rows: [] });
  });

  test("CoS に渡った文と、取り消した文は、重ねて出さない", () => {
    expect(shown(timelineOf(queued("a"), handed("a")), [sent("a", { delivered: true })])).toEqual({ bubble: undefined, rows: [] });
    expect(shown(timelineOf(queued("a"), { kind: "user_canceled", messageId: "a" }), [sent("a")])).toEqual({ bubble: undefined, rows: [] });
  });

  test("続けて送った2通目は、待ちの側に出す", () => {
    expect(shown(EMPTY_TIMELINE, [sent("a"), sent("b")])).toEqual({ bubble: "a", rows: ["b:送信中"] });
    expect(shown(timelineOf(queued("a")), [sent("a", { delivered: true }), sent("b")])).toEqual({ bubble: undefined, rows: ["a:待ち", "b:送信中"] });
  });

  test("返事の途中の文は、待ちの側で送信中から待ちに変わる", () => {
    const running = [queued("a"), handed("a")];
    const messages = [sent("a", { delivered: true }), sent("b")];
    expect(shown(timelineOf(...running), messages)).toEqual({ bubble: undefined, rows: ["b:送信中"] });
    expect(shown(timelineOf(...running, queued("b")), messages)).toEqual({ bubble: undefined, rows: ["b:待ち"] });
  });

  test("送り終わっても待ちのままの文は、取り消せる待ちに移す", () => {
    expect(shown(timelineOf(queued("a")), [sent("a", { delivered: true })])).toEqual({ bubble: undefined, rows: ["a:待ち"] });
  });

  test("ほかから届いた待ちがあれば、その後ろに並べる", () => {
    expect(shown(timelineOf(queued("other")), [sent("a")])).toEqual({ bubble: undefined, rows: ["other:待ち", "a:送信中"] });
  });

  test("送信中の表示と記録の発言は、同じ ID になる", () => {
    const { bubble } = placeMessages(EMPTY_TIMELINE, [sent("a")]);
    const recorded = timelineOf(queued("a"), handed("a")).items[0] as UserItem;
    expect(convertItem(bubble!).id).toBe(convertItem(recorded).id!);
  });
});

test("送り終わった文には印が付き、失敗した文は残らない", async () => {
  let shownMessages: readonly OutboxMessage[] = [];
  let id = 0;
  const release: { resolve: () => void; reject: () => void }[] = [];
  const outbox = new Outbox({
    createId: () => `m${++id}`,
    send: () => new Promise<void>((resolve, reject) => release.push({ resolve, reject: () => reject(new Error("断られた")) })),
    isRetryable: () => false,
    isRecorded: () => false,
    wait: () => Promise.resolve(),
    onChange: (messages) => (shownMessages = messages),
    onDrained: () => undefined,
    onFailed: () => undefined,
  });
  outbox.enqueue("a");
  outbox.enqueue("b");
  release[0]!.resolve();
  await Bun.sleep(1);
  expect(shownMessages.map((message) => message.delivered)).toEqual([true, undefined]);
  release[1]!.reject();
  await Bun.sleep(1);
  expect(shownMessages.map((message) => message.text)).toEqual(["a"]);
});
