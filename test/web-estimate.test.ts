import { describe, expect, test } from "bun:test";
import type { StreamEvent } from "../src/shared/protocol.ts";
import { formatEstimate } from "../src/web/lib/format.ts";
import { applyEvents, EMPTY_TIMELINE, type Timeline } from "../src/web/model/timeline.ts";

const at = "2026-01-01T00:00:00.000Z";
const estimateIn = (timeline: Timeline) => timeline.items.flatMap((item) => (item.kind === "run" ? item.parts : [])).flatMap((part) => (part.kind === "job" ? [part.job.estimate] : []))[0];

describe("所要時間の見込み", () => {
  test("中央値と p90 と件数を出し、少なければ実績不足と出す", () => {
    expect(formatEstimate({ count: 23, medianMs: 6 * 60_000 + 10_000, p90Ms: 14 * 60_000 })).toBe("見込み 6分 / 9割は14分以内（過去23件）");
    expect(formatEstimate({ count: 5, medianMs: 42_000, p90Ms: 3_900_000 })).toBe("見込み 42秒 / 9割は1時間05分以内（過去5件）");
    expect(formatEstimate({ count: 2 })).toBe("実績不足（過去2件）");
  });

  test("続きの見込みは差し替え、終わり際の続きは前のまま", () => {
    const events = [
      { seq: 1, at, kind: "user", text: "頼む" },
      { seq: 2, at, kind: "job_started", jobId: "b", botId: "w", description: "d", prompt: "p", detached: true, estimate: { count: 1 } },
      { seq: 3, at, kind: "job_finished", jobId: "b", botId: "w", status: "done", reply: "" },
      { seq: 4, at, kind: "job_resumed", jobId: "b" },
    ] satisfies StreamEvent[];
    const timeline = applyEvents(EMPTY_TIMELINE, events);
    expect(estimateIn(timeline)).toEqual({ count: 1 });
    const followed = applyEvents(timeline, [{ seq: 5, at, kind: "job_resumed", jobId: "b", estimate: { count: 9 } }]);
    expect(estimateIn(followed)).toEqual({ count: 9 });
  });
});
