import { describe, expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MessageReducer } from "../src/server/reducer.ts";
import type { EventBody, RunStatus, StreamEvent } from "../src/shared/protocol.ts";
import { convertItem, DELEGATE_TOOL } from "../src/web/model/thread.ts";
import {
  applyEvent,
  applyEvents,
  childJobs,
  closeInterrupted,
  conversationStatus,
  EMPTY_TIMELINE,
  hasOpenRun,
  jobsOf,
  lastRun,
  type RunItem,
  type Timeline,
} from "../src/web/model/timeline.ts";

function sdkEvents(fixture: string): { events: EventBody[]; reducer: MessageReducer } {
  const reducer = new MessageReducer(() => 0);
  const events: EventBody[] = [];
  for (const line of readFileSync(join(import.meta.dir, "fixtures", fixture), "utf8").trim().split("\n")) {
    const { events: produced, stop } = reducer.handle(JSON.parse(line) as SDKMessage);
    events.push(...produced);
    if (stop) break;
  }
  return { events, reducer };
}

function stamp(bodies: EventBody[], firstSeq = 1): StreamEvent[] {
  let seq = firstSeq;
  return bodies.map((body) => {
    if (body.kind === "text_delta") return { ...body, seq: null };
    const at = new Date(Date.UTC(2026, 11, 27, 0, 0, seq)).toISOString();
    return { ...body, seq: seq++, at } as StreamEvent;
  });
}

const user = (text: string): EventBody => ({ kind: "user", text });
const started: EventBody = { kind: "run_started", profile: "cto", model: "claude-haiku-5-5", agents: ["cos", "researcher"] };
const finished = (status: RunStatus, detail?: string): EventBody => ({ kind: "run_finished", status, detail, durationMs: 1200, turns: 1 });

function runOf(timeline: Timeline): RunItem {
  const run = lastRun(timeline);
  if (!run) throw new Error("run が無い");
  return run;
}

describe("2体を同時に呼んだ記録", () => {
  const { events } = sdkEvents("sdk-two-bots.jsonl");
  const stream = stamp([user("文字数と逆順を頼む"), started, ...events, finished("done")]);
  const firstFinish = stream.findIndex((event) => event.kind === "job_finished");

  test("1体めが終わる前は、2枚とも running で、道具の呼び出しはそれぞれのカードに入る", () => {
    const midway = applyEvents(EMPTY_TIMELINE, stream.slice(0, firstFinish));
    const jobs = jobsOf(runOf(midway));
    expect(jobs.map((job) => [job.botId, job.status])).toEqual([
      ["char-counter", "running"],
      ["reverser", "running"],
    ]);
    expect(conversationStatus(midway)).toBe("running");
    for (const job of jobs) {
      const tools = job.steps.filter((step) => step.kind === "tool");
      expect(tools.length).toBeGreaterThan(0);
      expect(job.steps.some((step) => step.kind === "tool" && step.name === "Bash" && step.output !== undefined)).toBe(true);
    }
    const [counter, reverser] = jobs;
    expect(JSON.stringify(counter!.steps)).toContain("agent-memory/char-counter");
    expect(JSON.stringify(counter!.steps)).not.toContain("agent-memory-local/reverser");
    expect(JSON.stringify(reverser!.steps)).toContain("agent-memory-local/reverser");
  });

  test("最後まで流すと、2枚とも done で報告を持ち、CoS のまとめが後ろに付く", () => {
    const done = applyEvents(EMPTY_TIMELINE, stream);
    const run = runOf(done);
    expect(run.status).toBe("done");
    expect(run.profile).toBe("cto");
    expect(jobsOf(run).map((job) => job.status)).toEqual(["done", "done"]);
    expect(jobsOf(run)[0]!.reply).toContain("7文字");
    expect(jobsOf(run)[1]!.reply).toContain("fedcba");
    expect(run.parts.map((part) => part.kind)).toEqual(["job", "job", "text"]);
    expect(conversationStatus(done)).toBe("done");
  });

  test("assistant-ui には、委譲を tool-call の部品として渡す", () => {
    const midway = applyEvents(EMPTY_TIMELINE, stream.slice(0, firstFinish));
    const message = convertItem(runOf(midway));
    expect(message.role).toBe("assistant");
    expect(message.status).toEqual({ type: "running" });
    const parts = message.content as Exclude<typeof message.content, string>;
    const calls = parts.filter((part) => part.type === "tool-call");
    expect(calls.map((call) => call.toolName)).toEqual([DELEGATE_TOOL, DELEGATE_TOOL]);
    expect(calls.map((call) => call.toolCallId)).toEqual(jobsOf(runOf(midway)).map((job) => job.jobId));
    expect(calls.every((call) => call.result === undefined && call.isError === false)).toBe(true);

    const done = convertItem(runOf(applyEvents(EMPTY_TIMELINE, stream)));
    expect(done.status).toEqual({ type: "complete", reason: "stop" });
  });

  test("変わらなかった発言と run は、同じオブジェクトのまま残る", () => {
    const first = applyEvents(EMPTY_TIMELINE, stream);
    const second = applyEvents(first, stamp([user("もう1件"), started], 100));
    expect(second.items[0]).toBe(first.items[0]);
    expect(second.items[1]).toBe(first.items[1]);
    const third = applyEvent(second, { kind: "text", text: "了解", seq: 200, at: "2026-12-27T00:10:00.000Z" });
    expect(third.items[1]).toBe(first.items[1]);
    expect(third.items[3]).not.toBe(second.items[3]);
  });
});

describe("失敗した委譲", () => {
  const { events } = sdkEvents("sdk-agent-denied.jsonl");
  const timeline = applyEvents(EMPTY_TIMELINE, stamp([user("文字数を数えて"), started, ...events, finished("done")]));

  test("カードは error になり、止められた理由を報告に持つ", () => {
    const [job] = jobsOf(runOf(timeline));
    expect(job!.status).toBe("error");
    expect(job!.reply).toContain("PreToolUse:Agent hook error");
    expect(runOf(timeline).status).toBe("done");
  });

  test("assistant-ui には isError の付いた部品として渡す", () => {
    const parts = convertItem(runOf(timeline)).content as Exclude<ReturnType<typeof convertItem>["content"], string>;
    const call = parts.find((part) => part.type === "tool-call");
    expect(call?.type === "tool-call" && call.isError).toBe(true);
  });
});

describe("利用上限", () => {
  const { reducer } = sdkEvents("sdk-usage-limit.jsonl");
  const outcome = reducer.outcome!;

  test("run_started が無くても run が閉じ、戻る時刻を持つ", () => {
    const timeline = applyEvents(
      EMPTY_TIMELINE,
      stamp([user("調べて"), { kind: "run_finished", status: outcome.status, detail: outcome.detail, limit: outcome.limit, durationMs: 2000 }]),
    );
    const run = runOf(timeline);
    expect(run.status).toBe("usage_limit");
    expect(run.limit?.resetsAt).toBe(1798318200);
    expect(run.profile).toBeUndefined();
    expect(run.parts).toEqual([]);
    expect(conversationStatus(timeline)).toBe("usage_limit");
    expect(convertItem(run).status).toEqual({ type: "incomplete", reason: "error", error: "利用上限に達した" });
  });
});

describe("書きかけの文", () => {
  const job: EventBody = { kind: "job_started", jobId: "job-a", botId: "researcher", description: "調査", prompt: "調べて" };

  test("CoS の text_delta は下書きに溜まり、text が届いたら捨てる", () => {
    let timeline = applyEvents(EMPTY_TIMELINE, stamp([user("ありがとう"), started]));
    timeline = applyEvents(timeline, stamp([{ kind: "text_delta", delta: "どう" }, { kind: "text_delta", delta: "いたし" }]));
    expect(runOf(timeline).draft).toBe("どういたし");
    const parts = convertItem(runOf(timeline)).content as Exclude<ReturnType<typeof convertItem>["content"], string>;
    expect(parts.at(-1)).toEqual({ type: "text", text: "どういたし" });

    timeline = applyEvents(timeline, stamp([{ kind: "text", text: "どういたしまして。" }], 3));
    expect(runOf(timeline).draft).toBe("");
    expect(runOf(timeline).parts).toHaveLength(1);
  });

  test("bot の text_delta は、その委譲の下書きにだけ入る", () => {
    const other: EventBody = { ...job, jobId: "job-b", botId: "skill-publisher" } as EventBody;
    let timeline = applyEvents(EMPTY_TIMELINE, stamp([user("2件"), started, job, other]));
    timeline = applyEvents(
      timeline,
      stamp([
        { kind: "text_delta", delta: "A1", jobId: "job-a" },
        { kind: "text_delta", delta: "B1", jobId: "job-b" },
        { kind: "text_delta", delta: "A2", jobId: "job-a" },
      ]),
    );
    expect(jobsOf(runOf(timeline)).map((item) => item.draft)).toEqual(["A1A2", "B1"]);
    expect(runOf(timeline).draft).toBe("");

    timeline = applyEvents(timeline, stamp([{ kind: "text", text: "A の発言", jobId: "job-a" }], 5));
    expect(jobsOf(runOf(timeline)).map((item) => item.draft)).toEqual(["", "B1"]);

    timeline = applyEvents(
      timeline,
      stamp([{ kind: "job_finished", jobId: "job-b", botId: "skill-publisher", status: "done", reply: "終わり" }], 6),
    );
    expect(jobsOf(runOf(timeline))[1]!.draft).toBe("");
  });

  test("run が終わると、残った下書きは捨てる", () => {
    let timeline = applyEvents(EMPTY_TIMELINE, stamp([user("止める"), started, job]));
    timeline = applyEvents(timeline, stamp([{ kind: "text_delta", delta: "途中" }, { kind: "text_delta", delta: "bot 途中", jobId: "job-a" }]));
    timeline = applyEvents(
      timeline,
      stamp(
        [{ kind: "job_finished", jobId: "job-a", botId: "researcher", status: "aborted", reply: "止められた" }, finished("aborted", "止められた")],
        4,
      ),
    );
    expect(runOf(timeline).draft).toBe("");
    expect(jobsOf(runOf(timeline))[0]).toMatchObject({ status: "aborted", draft: "", reply: "止められた" });
    expect(convertItem(runOf(timeline)).status).toEqual({ type: "incomplete", reason: "cancelled" });
  });

  test("動いている run が無いときの text_delta は捨てる", () => {
    const timeline = applyEvents(EMPTY_TIMELINE, stamp([user("ありがとう"), started, finished("done")]));
    expect(applyEvent(timeline, { kind: "text_delta", delta: "遅れて届いた", seq: null })).toBe(timeline);
  });
});

describe("止まり方", () => {
  const job: EventBody = { kind: "job_started", jobId: "job-a", botId: "researcher", description: "調査", prompt: "調べて" };

  for (const status of ["timeout", "max_turns", "error", "aborted"] as const) {
    test(`${status} で終わった run は、開いていた委譲も同じ状態で閉じる`, () => {
      const timeline = applyEvents(EMPTY_TIMELINE, stamp([user("調べて"), started, job, finished(status, `${status} の説明`)]));
      const run = runOf(timeline);
      expect(run.status).toBe(status);
      expect(run.detail).toBe(`${status} の説明`);
      expect(jobsOf(run)[0]!.status).toBe(status);
      expect(conversationStatus(timeline)).toBe(status);
    });
  }
});

describe("記録の読み直し", () => {
  const stream = stamp([user("ありがとう"), started, { kind: "text", text: "どういたしまして。" }, finished("done")]);

  test("同じ seq のイベントは2回目から捨てる", () => {
    const once = applyEvents(EMPTY_TIMELINE, stream);
    const twice = applyEvents(once, stream);
    expect(twice).toBe(once);
    expect(once.items).toHaveLength(2);
    expect(once.lastSeq).toBe(4);
  });

  test("何も無い会話は idle", () => {
    expect(conversationStatus(EMPTY_TIMELINE)).toBe("idle");
    expect(hasOpenRun(EMPTY_TIMELINE)).toBe(false);
  });
});

describe("途中で終わった記録", () => {
  const job: EventBody = { kind: "job_started", jobId: "job-a", botId: "researcher", description: "調査", prompt: "調べて" };
  const cut = applyEvents(EMPTY_TIMELINE, stamp([user("調べて"), started, job, { kind: "text", text: "調べ中", jobId: "job-a" }]));

  test("サーバーが動いていなければ、aborted として閉じて見せる", () => {
    expect(hasOpenRun(cut)).toBe(true);
    const shown = closeInterrupted(cut);
    const run = runOf(shown);
    expect(run.status).toBe("aborted");
    expect(run.interrupted).toBe(true);
    expect(jobsOf(run)[0]!.status).toBe("aborted");
    expect(conversationStatus(shown)).toBe("aborted");
    expect(hasOpenRun(cut)).toBe(true);
  });

  test("閉じた記録にはそのまま返す", () => {
    const closed = applyEvents(cut, stamp([finished("done")], 5));
    expect(closeInterrupted(closed)).toBe(closed);
  });

  test("閉じないまま次の発言が届いたら、前の run を aborted にして新しい run を開く", () => {
    const next = applyEvents(cut, stamp([user("もう一度")], 5));
    const runs = next.items.filter((item): item is RunItem => item.kind === "run");
    expect(runs.map((run) => run.status)).toEqual(["aborted", "running"]);
    expect(runs[0]!.interrupted).toBe(true);
    expect(jobsOf(runs[0]!)[0]!.status).toBe("aborted");
  });
});

describe("マネージャーの下で動くワーカー", () => {
  const { events } = sdkEvents("sdk-nested.jsonl");
  const stream = stamp([user("文字数と逆順を頼む"), started, ...events, finished("done")]);

  test("CoS の流れに出るカードはマネージャーの1枚で、ワーカーはその中に入る", () => {
    const run = runOf(applyEvents(EMPTY_TIMELINE, stream));
    const cards = run.parts.flatMap((part) => (part.kind === "job" ? [part.job] : []));
    expect(cards.map((job) => job.botId)).toEqual(["counter-manager"]);
    expect(childJobs(cards[0]!).map((job) => [job.botId, job.status])).toEqual([
      ["char-counter", "done"],
      ["reverser", "done"],
    ]);
    expect(childJobs(cards[0]!).every((job) => job.steps.some((step) => step.kind === "tool" && step.output !== undefined))).toBe(true);
    expect(jobsOf(run)).toHaveLength(3);
  });
  test("動いている間は、マネージャーもワーカーも running", () => {
    const firstFinish = stream.findIndex((event) => event.kind === "job_finished");
    const midway = runOf(applyEvents(EMPTY_TIMELINE, stream.slice(0, firstFinish)));
    expect(jobsOf(midway).map((job) => job.status)).toEqual(["running", "running", "running"]);
  });
  test("途中で止まると、入れ子のワーカーも閉じる", () => {
    const firstFinish = stream.findIndex((event) => event.kind === "job_finished");
    const cut = applyEvents(EMPTY_TIMELINE, [...stream.slice(0, firstFinish), ...stamp([finished("timeout")], 900)]);
    expect(jobsOf(runOf(cut)).map((job) => job.status)).toEqual(["timeout", "timeout", "timeout"]);
  });
});
