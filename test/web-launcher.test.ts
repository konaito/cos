import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import type { ConversationSummary } from "../src/shared/protocol.ts";
import { actionOf, judgeKey, moved, NEW_ROW, PAUSE_DONE_MS, PAUSE_OPEN_MS, PAUSE_UNSURE_MS, pauseFor, rowsFor, selectedRow, titleMatches, type Judged } from "../src/web/launcher/model.ts";
import { SuggestFlow, type Suggestion } from "../src/web/launcher/useSuggest.ts";
import type { SuggestResponse } from "../src/shared/launcher.ts";

const at = "2026-01-02T00:00:00.000Z";
const thread = (id: string, title: string): ConversationSummary => ({ id, title, createdAt: at, updatedAt: at, running: false, replying: false });
const threads = [thread("garden", "庭の水やりの予定"), thread("ledger", "家計簿の取り込み"), thread("search", "会話の検索の改善")];

const input = "水やりの時間を朝に変えて";
const fit: Judged = { key: input, best: "garden", near: ["ledger"] };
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
    const none: Judged = { key: "家計簿の取り込みとは何かを一般に教えて", near: ["ledger"] };
    expect(ids(none.key, none)).toEqual([NEW_ROW, "ledger"]);
    expect(destination(none.key, none, { armed: "ledger" })).toBe(NEW_ROW);
  });

  test("入力が変わると、前の判定の会話は下に残るだけで、送り先にはならない", () => {
    const changed = `${input}ほしい`;
    expect(ids(changed, fit)[0]).toBe(NEW_ROW);
    expect(ids(changed, fit)).toContain("garden");
    expect(destination(changed, fit, { armed: "garden" })).toBe(NEW_ROW);
  });

  test("別の会話が先頭に来た直後は、前に送り先だった扱いを引き継がない", () => {
    const other: Judged = { key: input, best: "ledger", near: [] };
    expect(destination(input, other, { armed: "garden" })).toBe(NEW_ROW);
  });

  test("持ち主が選んだ候補は、更新でも入力の変化でも変わらない", () => {
    expect(destination(input, fit, { picked: NEW_ROW, armed: "garden" })).toBe(NEW_ROW);
    expect(destination("別の話に変える", fit, { picked: "ledger" })).toBe("ledger");
    const late: Judged = { key: "別の話に変える", best: "search", near: [] };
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

describe("同じ判定を使う文", () => {
  test("末尾の句読点と空白、全角と半角の違いだけなら、同じ文にする", () => {
    for (const same of ["ログインを直して？", "ログインを直して?", "ログインを直して。", "ログインを直して！ ", "ログインを直して　…", "  ログインを直して"]) expect(judgeKey(same)).toBe(judgeKey("ログインを直して"));
    expect(judgeKey("ＣＳＶの取り込み")).toBe(judgeKey("CSVの取り込み"));
  });

  test("意味が変わる違いは、別の文にする", () => {
    for (const [one, other] of [["ログインを直して", "ログインを直さないで"], ["水やりを7時にして", "水やりを17時にして"], ["送信を止めて", "送信を止めないで"], ["C++の話", "Cの話"], ["1.5倍にして", "15倍にして"], ["直して、消して", "直して消して"], ["Test を直して", "test を直して"], ["50%にして", "50にして"]]) {
      expect(judgeKey(one!)).not.toBe(judgeKey(other!));
    }
  });

  test("打ち終わっていそうな文は短く、続きがありそうな所は長く待つ", () => {
    for (const done of ["水やりの時間を変えて。", "どうなった？", "直してください", "教えてほしい"]) expect(pauseFor(done)).toBe(PAUSE_DONE_MS);
    for (const open of ["京都の持ち物に", "水やりの時間を", "取り込みの日付について", "さっきの取り込み、"]) expect(pauseFor(open)).toBe(PAUSE_OPEN_MS);
    for (const unsure of ["請求書の体裁", "まだすり抜けるんだけど", "ログイン画面を開いて", "昨日直した", "取り込みが動かない"]) expect(pauseFor(unsure)).toBe(PAUSE_UNSURE_MS);
  });
});

describe("打っている間の判定", () => {
  type Asked = { text: string; signal: AbortSignal; answer: (response: SuggestResponse) => Promise<void> };
  let asked: Asked[];
  let standby: boolean[];
  let shown: Suggestion;
  let flow: SuggestFlow;
  beforeEach(() => {
    jest.useFakeTimers();
    asked = [];
    standby = [];
    shown = { asking: false };
    flow = new SuggestFlow({
      suggest: (text, signal) => {
        const reply = Promise.withResolvers<SuggestResponse>();
        asked.push({ text, signal, answer: async (response) => {
          reply.resolve(response);
          await reply.promise;
        } });
        return reply.promise;
      },
      standby: async (on) => void standby.push(on),
      change: (next) => {
        shown = next;
      },
    });
  });
  afterEach(() => {
    flow.stop();
    jest.useRealTimers();
  });
  const wait = (ms = PAUSE_OPEN_MS) => jest.advanceTimersByTime(ms);
  const found: SuggestResponse = { status: "ok", best: "garden", near: [] };
  const top = (text: string) => rowsFor(text, threads, shown.judged, undefined)[0]!.id;

  test("打ち終わりそうな文は、短い間で判定を始める", () => {
    flow.update("水やりの時間を変えてください", false);
    wait(PAUSE_DONE_MS - 1);
    expect(asked).toHaveLength(0);
    wait(1);
    expect(asked.map((one) => one.text)).toEqual(["水やりの時間を変えてください"]);
  });

  test("「?」を足しても呼び直さず、先頭の候補は戻らない", async () => {
    flow.update("水やりの時間を変えて", false);
    wait();
    await asked[0]!.answer(found);
    for (const text of ["水やりの時間を変えて?", "水やりの時間を変えて？ ", "水やりの時間を変えて。"]) {
      flow.update(text, false);
      expect(top(text)).toBe("garden");
    }
    wait();
    expect(asked).toHaveLength(1);
  });

  test("意味が変わる打ち足しは、前の判定を先頭にせず、呼び直す", async () => {
    flow.update("水やりの通知を直して", false);
    wait();
    await asked[0]!.answer(found);
    flow.update("水やりの通知を直さないで", false);
    expect(top("水やりの通知を直さないで")).toBe(NEW_ROW);
    wait();
    expect(asked.map((one) => one.text)).toEqual(["水やりの通知を直して", "水やりの通知を直さないで"]);
  });

  test("意味が変わった後に届く前の文の答えは、使わない", async () => {
    flow.update("水やりの通知を直して", false);
    wait();
    flow.update("水やりの通知を直さないで", false);
    expect(asked[0]!.signal.aborted).toBe(true);
    await asked[0]!.answer(found);
    expect(shown.judged).toBeUndefined();
  });

  test("変換中と、確定した「？」では、動いている呼び出しを止めない", async () => {
    flow.update("水やりの時間を変えて", false);
    wait();
    flow.update("水やりの時間を変えて?", true);
    wait();
    flow.update("水やりの時間を変えて？", false);
    wait();
    expect(asked).toHaveLength(1);
    expect(asked[0]!.signal.aborted).toBe(false);
    await asked[0]!.answer(found);
    expect(top("水やりの時間を変えて？")).toBe("garden");
  });

  test("変換中は呼ばず、確定してから待つ", () => {
    flow.update("みずやりのじかんを", true);
    wait();
    expect(asked).toHaveLength(0);
    flow.update("水やりの時間を変えて", false);
    wait();
    expect(asked).toHaveLength(1);
  });

  test("起こす合図は1回だけ送り、空にすると閉じる合図を送る", () => {
    flow.update("水や", false);
    expect(standby).toEqual([]);
    flow.update("水やりの", false);
    flow.update("水やりの時間", false);
    expect(standby).toEqual([true]);
    flow.update("", false);
    expect(standby).toEqual([true, false]);
    wait();
    expect(asked).toHaveLength(0);
  });

  test("呼び出しが起こした分を使った後、同じ文のままなら起こし直さない", async () => {
    flow.update("水やりの時間を変えて", false);
    wait();
    await asked[0]!.answer(found);
    flow.update("水やりの時間を変えて？", false);
    expect(standby).toEqual([true]);
    flow.update("水やりの時間を変えて、あと", false);
    expect(standby).toEqual([true, true]);
  });

  test("末尾の記号を入れて4字の問いは判定し、記号だけが違う打ち足しでは呼び直さない", async () => {
    for (const short of ["直った？", "どうだ？", "続きは？"]) {
      flow.update("", false);
      flow.update(short, false);
      wait();
      await asked.at(-1)!.answer(found);
      expect(asked.at(-1)!.text).toBe(short);
      for (const same of [`${short}？`, short.replace("？", "。")]) {
        flow.update(same, false);
        expect(top(same)).toBe("garden");
      }
      wait();
    }
    expect(asked.map((one) => one.text)).toEqual(["直った？", "どうだ？", "続きは？"]);
  });

  test("打った文が3字までなら、呼ばず、起こす合図も送らない", () => {
    flow.update("直った", false);
    wait();
    expect(asked).toHaveLength(0);
    expect(standby).toEqual([]);
  });
});
