import { describe, expect, test } from "bun:test";
import type { ConversationSummary } from "../src/shared/protocol.ts";
import { actionOf, moved, NEW_ROW, rowsFor, selectedRow, titleMatches, type Judged } from "../src/web/launcher/model.ts";

const at = "2026-01-02T00:00:00.000Z";
const thread = (id: string, title: string): ConversationSummary => ({ id, title, createdAt: at, updatedAt: at, running: false, replying: false });
const threads = [thread("garden", "庭の水やりの予定"), thread("ledger", "家計簿の取り込み"), thread("search", "会話の検索の改善")];

const input = "水やりの時間を朝に変えて";
const fit: Judged = { text: input, best: "garden", near: ["ledger"] };
const ids = (text: string, judged?: Judged, picked?: string) => rowsFor(text, threads, judged, picked).map((row) => row.id);

// 画面の Enter が送る先。
function destination(text: string, judged: Judged | undefined, options: { picked?: string; armed?: string } = {}) {
  return selectedRow(rowsFor(text, threads, judged, options.picked), options.picked, options.armed);
}

describe("ランチャーの候補と Enter の送り先", () => {
  test("計算の前と途中は、候補が無くても新しい会話が先頭で、送り先になる", () => {
    for (const text of ["", "まったく別の話をしたい"]) {
      expect(ids(text)).toEqual([NEW_ROW]);
      expect(destination(text, undefined)).toBe(NEW_ROW);
    }
  });

  test("合う会話が見つかると先頭に出て、新しい会話は下に残り、描かれてから送り先になる", () => {
    expect(ids(input, fit).slice(0, 3)).toEqual(["garden", NEW_ROW, "ledger"]);
    expect(destination(input, fit)).toBe(NEW_ROW);
    expect(destination(input, fit, { armed: "garden" })).toBe("garden");
  });

  test("合う会話が無いという判定では、題が似ていても新しい会話が先頭", () => {
    const none: Judged = { text: "家計簿の取り込みとは何かを一般に教えて", near: ["ledger"] };
    expect(ids(none.text, none)).toEqual([NEW_ROW, "ledger"]);
    expect(destination(none.text, none, { armed: "ledger" })).toBe(NEW_ROW);
  });

  test("入力が変わると、前の判定の会話は下に残るだけで、送り先にはならない", () => {
    const changed = `${input}ほしい`;
    expect(ids(changed, fit)[0]).toBe(NEW_ROW);
    expect(ids(changed, fit)).toContain("garden");
    expect(destination(changed, fit, { armed: "garden" })).toBe(NEW_ROW);
  });

  test("別の会話が先頭に来た直後は、前に送り先だった扱いを引き継がない", () => {
    const other: Judged = { text: input, best: "ledger", near: [] };
    expect(destination(input, other, { armed: "garden" })).toBe(NEW_ROW);
  });

  test("持ち主が選んだ候補は、更新でも入力の変化でも変わらない", () => {
    expect(destination(input, fit, { picked: NEW_ROW, armed: "garden" })).toBe(NEW_ROW);
    expect(destination("別の話に変える", fit, { picked: "ledger" })).toBe("ledger");
    const late: Judged = { text: "別の話に変える", best: "search", near: [] };
    expect(destination("別の話に変える", late, { picked: "ledger", armed: "search" })).toBe("ledger");
    expect(ids("別の話に変える", late, "ledger")).toEqual(["search", NEW_ROW, "ledger"]);
  });

  test("上下キーは、見えている行の間だけを動く", () => {
    const rows = rowsFor(input, threads, fit, undefined);
    expect(moved(rows, NEW_ROW, -1)).toBe("garden");
    expect(moved(rows, "garden", -1)).toBe("garden");
    expect(moved(rows, rows.at(-1)!.id, 1)).toBe(rows.at(-1)!.id);
  });

  test("題の一致は、ひらがなの並びだけでは当てない", () => {
    expect(titleMatches("家計簿を直したい", threads).map((one) => one.id)).toEqual(["ledger"]);
    expect(titleMatches("これのほうをみてほしいのだけど", threads)).toEqual([]);
    expect(titleMatches("検索", threads).map((one) => one.id)).toEqual(["search"]);
  });
});

describe("ランチャーのキー", () => {
  const key = (key: string, extra: Partial<Parameters<typeof actionOf>[0]> = {}) => actionOf({ key, keyCode: 0, isComposing: false, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...extra }, "garden", false);

  test("Enter は選ばれている候補へ、⌘Enter は何が選ばれていても新しい会話へ", () => {
    expect(key("Enter")).toEqual({ name: "send", row: "garden" });
    expect(key("Enter", { metaKey: true })).toEqual({ name: "send", row: NEW_ROW });
  });

  test("変換中のキーは、送信も選択も閉じるのもしない", () => {
    for (const composing of [{ isComposing: true }, { keyCode: 229 }, { isComposing: true, metaKey: true }, { keyCode: 229, metaKey: true }]) {
      for (const name of ["Enter", "ArrowDown", "ArrowUp", "Escape"]) expect(key(name, composing)).toBeUndefined();
    }
  });

  test("Shift+Enter は改行のまま、上下と Esc は選択と閉じる", () => {
    expect(key("Enter", { shiftKey: true })).toBeUndefined();
    expect(key("ArrowDown")).toEqual({ name: "move", step: 1 });
    expect(key("ArrowUp")).toEqual({ name: "move", step: -1 });
    expect(key("Escape")).toEqual({ name: "close" });
  });
});
