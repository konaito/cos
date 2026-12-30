import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import { AwakeClock } from "../src/server/awake.ts";
import { loadConfig } from "../src/server/config.ts";
import { estimateOf, samplesOf } from "../src/server/display.ts";
import { Journal } from "../src/server/journal.ts";
import type { LogEvent, PersistedBody, RunStatus } from "../src/shared/protocol.ts";

const log = (...bodies: PersistedBody[]) => bodies.map((body, index) => ({ ...body, seq: index + 1, at: new Date(index * 1000).toISOString() }) as LogEvent);
const started = (jobId: string, botId = "w"): PersistedBody => ({ kind: "job_started", jobId, botId, description: "d", prompt: "p", detached: true });
const finished = (jobId: string, durationMs: number | undefined, status: RunStatus = "done"): PersistedBody => ({ kind: "job_finished", jobId, botId: "w", status, reply: "", durationMs });
const told = (jobId: string): PersistedBody => ({ kind: "job_message", jobId, text: "続き" });
const resumed = (jobId: string): PersistedBody => ({ kind: "job_resumed", jobId });

describe("所要時間の集計", () => {
  test("終わった実行の実測だけを数える", () => {
    const failures = (["error", "usage_limit", "timeout", "max_turns", "aborted"] as const).flatMap((status) => [started(status), finished(status, 5, status)]);
    const events = log(
      started("ok"), finished("ok", 100),
      started("zero"), finished("zero", 0),
      started("none"), finished("none", undefined),
      started("rebuilt"), { ...finished("rebuilt", 900), rebuilt: true } as PersistedBody,
      { kind: "job_started", jobId: "old", botId: "w", description: "d", prompt: "p" }, finished("old", 7),
      started("running"),
      ...failures,
    );
    expect(samplesOf(events)).toEqual([{ botId: "w", followUp: false, ms: 100 }]);
  });

  test("tell_bot で続きを頼んだ実行は、最初の実行と分ける", () => {
    const events = log(started("a"), finished("a", 100), told("a"), resumed("a"), finished("a", 30), told("a"), resumed("a"), finished("a", 20, "aborted"));
    expect(samplesOf(events)).toEqual([
      { botId: "w", followUp: false, ms: 100 },
      { botId: "w", followUp: true, ms: 30 },
    ]);
  });

  test("終わり際に届いた文を読む続きは、1つの実行に足す", () => {
    const events = log(started("a"), told("a"), finished("a", 100), resumed("a"), finished("a", 10));
    expect(samplesOf(events)).toEqual([{ botId: "w", followUp: false, ms: 110 }]);
  });

  test("5件より少なければ、数字を出さない", () => {
    expect(estimateOf([])).toEqual({ count: 0 });
    expect(estimateOf([1, 2, 3, 4])).toEqual({ count: 4 });
  });

  test("中央値と、小さい順で9割目の値", () => {
    expect(estimateOf([5, 1, 4, 2, 3])).toEqual({ count: 5, medianMs: 3, p90Ms: 5 });
    expect(estimateOf([10, 9, 8, 7, 6, 5, 4, 3, 2, 1])).toEqual({ count: 10, medianMs: 6, p90Ms: 9 });
  });
});

describe("会話をまたいだ見込み", () => {
  const home = mkdtempSync(join(tmpdir(), "cos-estimate-"));
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  test("全部の会話の、同じ bot の実績を合わせる", () => {
    const app = new App(loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), agentsRoot: join(import.meta.dir, ".."), camHome: undefined }));
    for (const [conversation, durations] of [[1, [10, 20, 30]], [2, [40, 50]]] as const) {
      const { id } = app.conversations.create();
      for (const [index, ms] of durations.entries()) {
        const jobId = `b-${conversation}-${index}`;
        app.conversations.log(id).append(started(jobId));
        app.conversations.log(id).append(finished(jobId, ms));
      }
    }
    expect(app.conversations.estimate("w", false)).toEqual({ count: 5, medianMs: 30, p90Ms: 50 });
    expect(app.conversations.estimate("w", true)).toEqual({ count: 0 });
    expect(app.conversations.estimate("ほかの bot", false)).toEqual({ count: 0 });
  });

  test("集計に失敗しても、投げない", () => {
    const journal = new Journal({
      log: { read: () => [] } as never,
      save: () => {},
      estimate: () => {
        throw new Error("読めない");
      },
    }, new AwakeClock());
    expect(journal.estimate("w", false)).toBeUndefined();
  });
});
