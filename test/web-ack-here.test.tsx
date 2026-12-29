import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { AttentionItem, AttentionKind } from "../src/shared/attention.ts";
import { AckHere } from "../src/web/app/AckHere.tsx";
import { ackableIn } from "../src/web/app/attentionSummary.ts";

const item = (conversationId: string, kind: AttentionKind): AttentionItem => ({ key: `${kind}:${conversationId}`, fingerprint: "f", kind, conversationId, conversationTitle: "会話", text: "", since: "2026-12-29T00:00:00.000Z" });

const items = [item("c-1", "failed"), item("c-1", "unshipped"), item("c-1", "pr"), item("c-1", "review"), item("c-2", "unshipped")];

const shown = (list: AttentionItem[], conversationId?: string) =>
  renderToStaticMarkup(<AckHere attention={{ data: { items: list, running: { bots: 0, replies: 0, waiting: 0 } }, refresh: () => {} }} conversationId={conversationId} />);

test("対象は、開いている会話の、未読でない対応待ちだけ", () => {
  expect(ackableIn(items, "c-1").map((one) => one.kind)).toEqual(["failed", "unshipped", "pr"]);
  expect(ackableIn(items, undefined)).toEqual([]);
});

test("対象があれば、件数の分かる名前のボタンを出す", () => {
  const html = shown(items, "c-1");
  expect(html).toContain('data-testid="attention-ack-here"');
  expect(html).toContain('aria-label="この会話の対応待ち3件を対応済みにする（⌘D）"');
  expect(html).toContain('title="この会話の対応待ち3件を対応済みにする（⌘D）"');
});

test("会話を開いていない、対応待ちが無い、未読だけのときは、ボタンを出さない", () => {
  expect(shown(items)).toBe("");
  expect(shown(items, "c-3")).toBe("");
  expect(shown([item("c-1", "review")], "c-1")).toBe("");
});
