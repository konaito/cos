import { describe, expect, test } from "bun:test";
import { sidebarOrder } from "../src/web/app/AppSidebar.tsx";
import { groupThreads } from "../src/web/lib/threadGroups.ts";

const NOW = new Date(2027, 0, 2, 12);
const TODAY = new Date(2027, 0, 2, 9);
const YESTERDAY = new Date(2027, 0, 1, 9);
const EARLIER = new Date(2026, 11, 20, 9);

type Row = { id: string; updatedAt: Date; attention?: { kind: string }; problem?: string; running?: boolean };
const row = (id: string, updatedAt: Date, more: Partial<Row> = {}): Row => ({ id, updatedAt, ...more });
const marked = { attention: { kind: "review" } };
const shape = (rows: Row[]) => groupThreads(rows, NOW).map((group) => [group.label, group.threads.map((thread) => thread.id)]);

describe("会話の一覧の見出し", () => {
  test("印のある会話は日付に関係なく要確認にだけ出て、順は変わらない", () => {
    const rows = [row("a", TODAY), row("b", TODAY, marked), row("c", YESTERDAY), row("d", EARLIER, marked), row("e", EARLIER)];
    expect(shape(rows)).toEqual([
      ["要確認", ["b", "d"]],
      ["今日", ["a"]],
      ["昨日", ["c"]],
      ["それ以前", ["e"]],
    ]);
  });

  test("黄色い三角も印に数え、動いているだけの行は数えない", () => {
    expect(shape([row("a", TODAY, { running: true }), row("b", TODAY, { problem: "エラー" })])).toEqual([
      ["要確認", ["b"]],
      ["今日", ["a"]],
    ]);
  });

  test("0件の見出しは出さない", () => {
    expect(shape([row("a", TODAY)])).toEqual([["今日", ["a"]]]);
    expect(shape([row("a", TODAY, marked), row("b", YESTERDAY)])).toEqual([
      ["要確認", ["a"]],
      ["昨日", ["b"]],
    ]);
    expect(shape([])).toEqual([]);
  });
});

describe("サイドバーを閉じている間の並び", () => {
  const conversation = (id: string, lastStatus: "done" | "error" = "done") => ({ id, title: id, createdAt: EARLIER.toISOString(), updatedAt: EARLIER.toISOString(), lastStatus, running: false, replying: false });
  const conversations = [conversation("a"), conversation("b", "error"), conversation("c")];
  const unread = { key: "review:c", fingerprint: "1", kind: "review" as const, conversationId: "c", conversationTitle: "c", text: "", since: EARLIER.toISOString() };

  test("対応待ちの印がある会話が先になる", () => {
    expect(sidebarOrder(conversations, [unread], true)).toEqual(["c", "a", "b"]);
  });

  test("対応待ちが読めていない間は、失敗した会話が先になる", () => {
    expect(sidebarOrder(conversations, [], false)).toEqual(["b", "a", "c"]);
  });
});
