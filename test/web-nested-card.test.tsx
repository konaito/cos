import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { EventBody, RunStatus, StreamEvent } from "../src/shared/protocol.ts";
import { JobList } from "../src/web/chat/JobList.tsx";
import { rootJobs } from "../src/web/model/queries.ts";
import { applyEvents, EMPTY_TIMELINE } from "../src/web/model/timeline.ts";

const started = (jobId: string, parentJobId?: string): EventBody => ({ kind: "job_started", jobId, botId: "worker", description: jobId, prompt: "依頼", parentJobId, detached: true });
const finished = (jobId: string, status: RunStatus): EventBody => ({ kind: "job_finished", jobId, botId: "worker", status, reply: "報告", durationMs: 1 });

function rendered(bodies: EventBody[], reveal?: string): string {
  const events = bodies.map((body, index) => ({ ...body, seq: index + 1, at: new Date(Date.UTC(2026, 11, 30, 0, 0, index)).toISOString() }) as StreamEvent);
  return renderToStaticMarkup(<JobList jobs={rootJobs(applyEvents(EMPTY_TIMELINE, events))} focusedJobId={reveal} />);
}

const classesOf = (markup: string, pattern: RegExp) =>
  [...markup.matchAll(pattern)].map((match) => /\sclass="([^"]*)"/.exec(match[0])?.[1] ?? "");

const PARTS = {
  card: /<div[^>]*data-slot="task-card"[^>]*>/g,
  header: /data-slot="task-card-header"[^>]*><button[^>]*>/g,
  transcript: /<div[^>]*data-slot="task-card-transcript"[^>]*>/g,
  result: /<div[^>]*data-slot="task-card-result"[^>]*>/g,
};

function expectSameLook(markup: string, part: keyof typeof PARTS, count: number) {
  const classes = classesOf(markup, PARTS[part]);
  expect(classes).toHaveLength(count);
  expect(new Set(classes).size).toBe(1);
}

const family = [started("outer"), started("middle", "outer"), started("inner", "middle")];

describe("入れ子の bot のカード", () => {
  test("実行中で閉じた親の中でも、外側と同じ枠と頭", () => {
    const markup = rendered(family);
    expectSameLook(markup, "card", 3);
    expectSameLook(markup, "header", 3);
    expectSameLook(markup, "result", 3);
  });

  test.each<RunStatus>(["done", "error", "usage_limit", "aborted"])("%s で終わって開いた状態でも、外側と同じ枠と中身", (status) => {
    const markup = rendered([...family, finished("inner", status), finished("middle", status), finished("outer", status)], "inner");
    expectSameLook(markup, "card", 3);
    expectSameLook(markup, "header", 3);
  });

  test("カードは文字の大きさと色を自分で持ち、置かれた場所から引き継がない", () => {
    for (const classes of classesOf(rendered(family), PARTS.card)) expect(classes.split(" ")).toEqual(expect.arrayContaining(["text-base", "text-foreground"]));
  });

  test("開いた親と子の中身の並びは、同じ形", () => {
    const markup = rendered([...family, finished("inner", "error"), finished("middle", "error"), finished("outer", "error")]);
    expectSameLook(markup, "transcript", 3);
  });
});
