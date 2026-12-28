import { expect, test } from "bun:test";
import { clip, jobsOf, jobStatsOf, newestFirst, titleOf, usageOf } from "../src/server/display.ts";
import type { LogEvent, PersistedBody } from "../src/shared/protocol.ts";

const log = (...bodies: PersistedBody[]): LogEvent[] => bodies.map((body, i) => ({ ...body, seq: i + 1, at: `2026-01-01T00:00:0${i}.000Z` }));
const started = (jobId: string): PersistedBody => ({ kind: "job_started", jobId, botId: "progress", description: jobId, prompt: "p", detached: true });
const finished = (jobId: string): PersistedBody => ({ kind: "job_finished", jobId, botId: "progress", status: "done", reply: "終わり" });

test("長い道具の出力は、切って省いた字数を付ける", () => {
  expect(clip("a".repeat(8000))).toBe("a".repeat(8000));
  expect(clip("a".repeat(8003))).toBe(`${"a".repeat(8000)}\n…（3字を省いた）`);
});

test("消費は、モデルごとの数を足す", () => {
  expect(usageOf(undefined)).toBeUndefined();
  expect(usageOf({})).toBeUndefined();
  expect(usageOf({ a: { inputTokens: 1, costUSD: 0.5 }, b: { inputTokens: 2, outputTokens: 3, cacheReadInputTokens: 4, cacheCreationInputTokens: 5 } })).toEqual({ costUsd: 0.5, inputTokens: 3, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 5 });
});

test("会話の題は、空白をまとめて40字まで。文が無ければ画像", () => {
  expect(titleOf("a\n\n b")).toBe("a b");
  expect(titleOf("あ".repeat(41))).toBe("あ".repeat(40));
  expect(titleOf("")).toBe("画像");
});

test("仕事の一覧は、終わりと続きの再開を写す", () => {
  const unfinished = () => "aborted" as const;
  const jobs = jobsOf("c", log(started("a"), finished("a"), started("b"), finished("b"), { kind: "job_resumed", jobId: "b" }, finished("x")), unfinished);
  expect(jobs.map(({ jobId, status, reply, endedAt }) => [jobId, status, reply, endedAt])).toEqual([
    ["a", "done", "終わり", "2026-01-01T00:00:01.000Z"],
    ["b", "aborted", "", undefined],
  ]);
  expect(newestFirst(jobs).map((job) => job.jobId)).toEqual(["b", "a"]);
});

test("件数と、動いている仕事", () => {
  const jobs = newestFirst(jobsOf("c", log(started("a"), started("b"), finished("a")), () => "running"));
  expect(jobStatsOf(jobs)).toEqual({ jobCount: 2, lastJobAt: "2026-01-01T00:00:01.000Z", runningJobs: [{ jobId: "b", conversationId: "c", description: "b", startedAt: "2026-01-01T00:00:01.000Z" }] });
  expect(jobStatsOf([])).toEqual({ jobCount: 0, lastJobAt: undefined, runningJobs: [] });
});
