import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RunMeta } from "../src/web/chat/RunFooter.tsx";
import { replyTime } from "../src/web/lib/format.ts";
import type { RunItem } from "../src/web/model/timeline.ts";

const at = (year: number, month: number, day: number, hour: number, minute: number, second = 0) =>
  new Date(year, month - 1, day, hour, minute, second).toISOString();
const now = new Date(2026, 11, 30, 15, 0);

describe("返事の時刻", () => {
  test("今日の返事は、24時間表記の時と分だけ", () => {
    expect(replyTime(at(2026, 12, 30, 14, 32), now)?.label).toBe("14:32");
    expect(replyTime(at(2026, 12, 30, 0, 5), now)?.label).toBe("00:05");
  });

  test("今日より前は日付を付け、年が違えば年も付ける", () => {
    expect(replyTime(at(2026, 12, 29, 14, 32), now)?.label).toBe("12/29 14:32");
    expect(replyTime(at(2025, 12, 30, 9, 5), now)?.label).toBe("2025/12/30 09:05");
  });

  test("日付と年をまたぐと、同じ返事に日付と年が付く", () => {
    const made = at(2026, 12, 31, 23, 59);
    expect(replyTime(made, new Date(2026, 11, 31, 23, 59))?.label).toBe("23:59");
    expect(replyTime(made, new Date(2027, 0, 1, 0, 1))?.label).toBe("2026/12/31 23:59");
  });

  test("正確な時刻は、年月日と秒まで", () => {
    expect(replyTime(at(2026, 12, 30, 14, 32, 7), now)?.exact).toBe("2026/12/30 14:32:07");
  });

  test("記録に時刻が無いか読めなければ、出さない", () => {
    expect(replyTime(undefined, now)).toBeUndefined();
    expect(replyTime("", now)).toBeUndefined();
    expect(replyTime("壊れた値", now)).toBeUndefined();
  });
});

describe("返事の下の行", () => {
  const made = new Date().toISOString();
  const run = (extra: Partial<RunItem>) =>
    ({ kind: "run", status: "done", durationMs: 19_000, turns: 2, model: "claude-opus-5-6", profile: "cto", parts: [], ...extra }) as unknown as RunItem;
  const text = (extra: Partial<RunItem>) =>
    renderToStaticMarkup(<RunMeta run={run(extra)} />)
      .replaceAll("<!-- -->", "")
      .replace(/<[^>]+>/g, "");

  test("時刻を先頭に足し、いまの項目は残す", () => {
    const label = replyTime(made)!.label;
    expect(text({ endedAt: made })).toBe(`${label} · 19秒 · 2ターン · claude-opus-5-6 · cto`);
    expect(renderToStaticMarkup(<RunMeta run={run({ endedAt: made })} />)).toContain(`title="${replyTime(made)!.exact}"`);
  });

  test("時刻の記録が無ければ、時刻だけ省く", () => {
    expect(text({})).toBe("19秒 · 2ターン · claude-opus-5-6 · cto");
  });

  test("中断扱いの返事は、後から付いた時刻を出さない", () => {
    expect(text({ status: "aborted", interrupted: true, endedAt: made })).toBe("19秒 · 2ターン · claude-opus-5-6 · cto");
  });

  test("ほかの項目が無くても、時刻は出す", () => {
    expect(text({ endedAt: made, durationMs: undefined, turns: undefined, model: undefined, profile: undefined })).toBe(replyTime(made)!.label);
  });
});
