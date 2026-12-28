import { afterEach, describe, expect, test } from "bun:test";
import type { BotSummary } from "../src/shared/protocol.ts";
import { api } from "../src/web/lib/api.ts";
import { byRecentUse } from "../src/web/lib/bots.ts";

function bot(name: string, extra: Partial<BotSummary> = {}): BotSummary {
  return {
    name,
    description: "",
    file: `${name}.md`,
    loadable: true,
    entrance: false,
    origin: "default",
    access: "none",
    jobCount: extra.lastJobAt ? 1 : 0,
    runningJobs: [],
    memoryFileCount: 0,
    ...extra,
  };
}

const names = (bots: BotSummary[]) => bots.map((item) => item.name);

const BOTS = [
  bot("alpha"),
  bot("older", { lastJobAt: "2026-12-27T09:00:00.000Z" }),
  bot("broken", { loadable: false, lastJobAt: "2026-12-28T12:00:00.000Z" }),
  bot("cos", { entrance: true }),
  bot("newer", { lastJobAt: "2026-12-28T09:00:00.000Z" }),
  bot("zulu"),
];
const ORDER = ["cos", "newer", "older", "alpha", "broken", "zulu"];

describe("bot の並び", () => {
  test("窓口、最近使った順、使っていない bot と読み込めない定義の名前順で並ぶ", () => {
    expect(names(byRecentUse(BOTS))).toEqual(ORDER);
  });

  test("使うと上へ移る", () => {
    const used = BOTS.map((item) => (item.name === "zulu" ? { ...item, lastJobAt: "2026-12-28T10:00:00.000Z" } : item));
    expect(names(byRecentUse(used))).toEqual(["cos", "zulu", "newer", "older", "alpha", "broken"]);
  });

  test("最後に使った時刻が同じなら名前順で並ぶ", () => {
    const at = "2026-12-28T09:00:00.000Z";
    expect(names(byRecentUse([bot("b", { lastJobAt: at }), bot("a", { lastJobAt: at })]))).toEqual(["a", "b"]);
  });

  test("元の配列は並べ替えない", () => {
    const before = names(BOTS);
    byRecentUse(BOTS);
    expect(names(BOTS)).toEqual(before);
  });
});

describe("画面が読む bot の一覧", () => {
  const original = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = original;
  });

  test("API の返事を並べ替えて渡す", async () => {
    globalThis.fetch = (async () => Response.json(BOTS)) as unknown as typeof fetch;
    expect(names(await api.bots())).toEqual(ORDER);
  });
});
