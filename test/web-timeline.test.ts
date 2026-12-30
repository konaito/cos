import { describe, expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MessageReducer } from "../src/server/reducer.ts";
import type { EventBody, RunStatus, StreamEvent } from "../src/shared/protocol.ts";
import { convertItem, DELEGATE_TOOL } from "../src/web/model/thread.ts";
import { childJobs, type Job } from "../src/web/model/jobs.ts";
import { conversationStatus, jobsOf, lastRun, messageState, rootJobs, runningJobsOf } from "../src/web/model/queries.ts";
import { applyEvent, applyEvents, closeInterrupted, EMPTY_TIMELINE, hasOpenRun, type RunItem, type Timeline } from "../src/web/model/timeline.ts";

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
    expect(convertItem(run).status).toEqual({ type: "incomplete", reason: "error", error: "利用上限に達しました" });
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

  test("サーバーが立て直しのときに閉じた返事は、持ち主が止めた返事と見分けが付く", () => {
    const recovered = applyEvents(cut, stamp([{ kind: "run_finished", status: "aborted", interrupted: true, durationMs: 0 }], 5));
    expect(runOf(recovered)).toMatchObject({ status: "aborted", interrupted: true });
    expect(runOf(applyEvents(cut, stamp([finished("aborted")], 5))).interrupted).toBeUndefined();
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

describe("待ちの文", () => {
  const queued = (messageId: string, text: string): EventBody => ({ kind: "user_queued", messageId, text });
  const handed = (messageId: string, text: string): EventBody => ({ kind: "user", messageId, text });
  const waiting = (timeline: Timeline) => timeline.queued.map((message) => [message.messageId, message.text]);

  test("送った順に並び、渡ると消えて発言になる", () => {
    const events = stamp([handed("m0", "調べて"), started, queued("m1", "1通目"), queued("m2", "2通目"), queued("m1", "1通目")]);
    const both = applyEvents(EMPTY_TIMELINE, events);
    expect(waiting(both)).toEqual([["m1", "1通目"], ["m2", "2通目"]]);
    expect(both.items).toHaveLength(2);
    const next = applyEvents(both, stamp([finished("done"), handed("m1", "1通目")], 6));
    expect(waiting(next)).toEqual([["m2", "2通目"]]);
    expect(next.items.map((item) => (item.kind === "user" ? item.text : item.status))).toEqual(["調べて", "done", "1通目", "running"]);
  });

  test("取り消すと、発言にならずに消え、取り消した ID が残る", () => {
    const timeline = applyEvents(EMPTY_TIMELINE, stamp([queued("m1", "やめる"), queued("m2", "残す"), { kind: "user_canceled", messageId: "m1" }]));
    expect(waiting(timeline)).toEqual([["m2", "残す"]]);
    expect(timeline.items).toEqual([]);
    expect(messageState(timeline, "m1")).toBe("canceled");
    expect(messageState(timeline, "m2")).toBe("queued");
    expect(messageState(timeline, "m3")).toBeUndefined();
    expect(messageState(applyEvents(timeline, stamp([handed("m2", "残す")], 4)), "m2")).toBe("handed");
  });

  test("待ちが変わらないイベントでは、待ちの配列は同じオブジェクトのまま", () => {
    const before = applyEvents(EMPTY_TIMELINE, stamp([handed("m0", "調べて"), started, queued("m1", "次")]));
    expect(applyEvents(before, stamp([{ kind: "text", text: "調べた" }], 4)).queued).toBe(before.queued);
  });
});

describe("返事の途中に渡した文", () => {
  const during: EventBody = { kind: "user", messageId: "m1", text: "ついでに", during: true };
  const before = [user("調べて"), started, { kind: "text", text: "調べ始めた" } as EventBody, { kind: "tool_call", id: "t1", name: "mcp__cos__list_bots", input: {} } as EventBody];

  test("その位置に出て、前の部分は中断にならず、続きが下に付く", () => {
    const timeline = applyEvents(
      EMPTY_TIMELINE,
      stamp([...before, during, { kind: "tool_result", id: "t1", output: "[]", isError: false }, { kind: "text", text: "続き" }]),
    );
    expect(timeline.items.map((item) => item.kind)).toEqual(["user", "run", "user", "run"]);
    const [first, second] = timeline.items.filter((item): item is RunItem => item.kind === "run");
    expect(first).toMatchObject({ status: "done", continued: true });
    expect(first!.interrupted).toBeUndefined();
    expect(first!.parts.map((part) => part.kind)).toEqual(["text", "tool"]);
    expect(first!.parts[1]).toMatchObject({ id: "t1", output: "[]" });
    expect(second).toMatchObject({ status: "running", profile: "cto", runId: first!.runId });
    expect(second!.id).not.toBe(first!.id);
    expect(second!.parts).toMatchObject([{ kind: "text", text: "続き" }]);
    expect(conversationStatus(timeline)).toBe("running");
    expect(conversationStatus(applyEvents(timeline, stamp([finished("done")], 8)))).toBe("done");
  });

  test("まだ何も出ていない返事は割らず、文を返事の上に置く", () => {
    const timeline = applyEvents(EMPTY_TIMELINE, stamp([user("調べて"), started, during]));
    expect(timeline.items.map((item) => (item.kind === "user" ? item.text : item.status))).toEqual(["調べて", "ついでに", "running"]);
  });

  test("書きかけの文は続きの側へ移る", () => {
    const writing = applyEvents(EMPTY_TIMELINE, stamp([...before, { kind: "text_delta", delta: "書きか" }]));
    const split = applyEvents(writing, stamp([during], 5));
    const [first, second] = split.items.filter((item): item is RunItem => item.kind === "run");
    expect([first!.draft, second!.draft]).toEqual(["", "書きか"]);
  });

  test("止めると、結果の来なかった操作は、前の部分にあっても実行中のまま残らない", () => {
    const timeline = applyEvents(EMPTY_TIMELINE, stamp([...before, during, finished("aborted")]));
    const first = timeline.items[1] as RunItem;
    expect(first.status).toBe("done");
    expect(first.parts[1]).toMatchObject({ id: "t1", abandoned: true });
  });
});

describe("返事と別に動く bot", () => {
  const start = (jobId: string, botId: string, parentJobId?: string): EventBody => ({
    kind: "job_started",
    jobId,
    botId,
    description: botId,
    prompt: "頼む",
    detached: true,
    ...(parentJobId && { parentJobId }),
  });
  const end = (jobId: string, status: RunStatus = "done", reply = "終わった"): EventBody => ({ kind: "job_finished", jobId, botId: "researcher", status, reply });
  const base = [user("調べて"), started, start("a", "researcher"), start("m", "dev-manager"), { kind: "text", text: "任せた" } as EventBody];
  const statuses = (timeline: Timeline) => runsOf(timeline).flatMap(jobsOf).map((job) => [job.jobId, job.status]);
  const runsOf = (timeline: Timeline) => timeline.items.filter((item): item is RunItem => item.kind === "run");
  const find = (timeline: Timeline, jobId: string): Job => runsOf(timeline).flatMap(jobsOf).find((job) => job.jobId === jobId)!;

  for (const status of ["done", "aborted", "timeout"] as const) {
    test(`返事が ${status} で終わっても動き続け、job_finished だけで終わる`, () => {
      const replied = applyEvents(EMPTY_TIMELINE, stamp([...base, finished(status)]));
      expect(conversationStatus(replied)).toBe(status);
      expect(statuses(replied)).toEqual([["a", "running"], ["m", "running"]]);
      expect(runningJobsOf(replied)).toBe(2);
      const one = applyEvents(replied, stamp([end("a")], 7));
      expect(statuses(one)).toEqual([["a", "done"], ["m", "running"]]);
      expect(runningJobsOf(one)).toBe(1);
      expect(conversationStatus(one)).toBe(status);
    });
  }

  test("返事が途中で切れた記録でも、切り離した bot は閉じない", () => {
    const cut = applyEvents(EMPTY_TIMELINE, stamp(base));
    expect(statuses(closeInterrupted(cut)).map(([, status]) => status)).toEqual(["running", "running"]);
    expect(statuses(applyEvents(cut, stamp([user("次")], 6))).map(([, status]) => status)).toEqual(["running", "running"]);
  });

  test("返事が終わった後も、書きかけ、発言、操作がカードに届き、返事は始まらない", () => {
    const replied = applyEvents(EMPTY_TIMELINE, stamp([...base, finished("done")]));
    const writing = applyEvents(replied, stamp([{ kind: "text_delta", delta: "調べ", jobId: "a" }]));
    expect(find(writing, "a").draft).toBe("調べ");
    const worked = applyEvents(
      writing,
      stamp([{ kind: "text", text: "調べた", jobId: "a" }, { kind: "tool_call", id: "t", name: "Bash", input: {}, jobId: "a" }, { kind: "tool_result", id: "t", output: "ok", isError: false, jobId: "a" }], 7),
    );
    expect(find(worked, "a").steps).toMatchObject([{ kind: "text", text: "調べた" }, { kind: "tool", output: "ok" }]);
    expect(conversationStatus(worked)).toBe("done");
  });

  test("マネージャーが後の返事の間に立てたワーカーも、親のカードの中に入る", () => {
    const later = applyEvents(EMPTY_TIMELINE, stamp([...base, finished("done"), user("別件"), started, start("w", "implementer", "m")]));
    expect(childJobs(find(later, "m")).map((job) => job.jobId)).toEqual(["w"]);
    expect(runsOf(later)[1]!.parts).toEqual([]);
    const after = applyEvents(later, stamp([finished("done"), start("w2", "verifier", "m"), end("m", "aborted")], 10));
    expect(childJobs(find(after, "m")).map((job) => [job.jobId, job.status])).toEqual([["w", "running"], ["w2", "running"]]);
    expect(conversationStatus(after)).toBe("done");
  });

  test("返事が閉じた直後に記録された bot は、その返事に付き、返事を開き直さない", () => {
    const timeline = applyEvents(EMPTY_TIMELINE, stamp([user("調べて"), started, finished("aborted"), start("a", "researcher")]));
    expect(conversationStatus(timeline)).toBe("aborted");
    expect(statuses(timeline)).toEqual([["a", "running"]]);
  });

  test("結果が届くと、持ち主の文が無くても新しい返事が始まる", () => {
    const woken = applyEvents(EMPTY_TIMELINE, stamp([...base, finished("done"), end("a"), { kind: "notices", jobIds: ["a"] }]));
    expect(woken.items.map((item) => item.kind)).toEqual(["user", "run", "run"]);
    expect(runOf(woken)).toMatchObject({ status: "running", fromNotices: true, parts: [] });
    const done = applyEvents(woken, stamp([started, { kind: "text", text: "まとめ" }, finished("done")], 9));
    expect(done.items).toHaveLength(3);
    expect(conversationStatus(done)).toBe("done");
  });

  test("空の知らせは、渡し直した文で始まる、ただの返事として扱う", () => {
    const timeline = applyEvents(EMPTY_TIMELINE, stamp([...base, finished("done"), { kind: "notices", jobIds: [] }]));
    expect(conversationStatus(timeline)).toBe("running");
    expect(runOf(timeline).fromNotices).toBeUndefined();
  });

  test("返事の途中に届いた結果は、返事を割らない", () => {
    const timeline = applyEvents(EMPTY_TIMELINE, stamp([...base, end("a"), { kind: "notices", jobIds: ["a"], during: true }]));
    expect(timeline.items).toHaveLength(2);
    expect(conversationStatus(timeline)).toBe("running");
  });

  test("追加の指示は bot の発言と別の種類で入り、終わった bot は実行中に戻って、もう一度終わる", () => {
    const again = applyEvents(
      EMPTY_TIMELINE,
      stamp([...base, finished("done"), end("a", "done", "1回目"), { kind: "job_message", jobId: "a", text: "もう少し" }, { kind: "job_resumed", jobId: "a" }]),
    );
    expect(find(again, "a").steps).toMatchObject([{ kind: "message", text: "もう少し" }]);
    expect(find(again, "a")).toMatchObject({ status: "running", reply: "" });
    expect(find(again, "a").endedAt).toBeUndefined();
    const finishedAgain = applyEvents(again, stamp([end("a", "done", "2回目")], 10));
    expect(find(finishedAgain, "a")).toMatchObject({ status: "done", reply: "2回目" });
  });

  test("CoS の返事が終わっていれば、bot が動いていても assistant-ui には終わった発言として渡す", () => {
    const replied = applyEvents(EMPTY_TIMELINE, stamp([...base, finished("done")]));
    expect(convertItem(runOf(replied)).status).toEqual({ type: "complete", reason: "stop" });
  });

  test("記録を頭から読み直しても、届くたびに足した画面と同じになる", () => {
    const events = stamp([
      ...base,
      { kind: "user_queued", messageId: "m1", text: "ついでに" },
      { kind: "user", messageId: "m1", text: "ついでに", during: true },
      { kind: "text_delta", delta: "はい" },
      { kind: "text", text: "はい" },
      { kind: "user_queued", messageId: "m2", text: "次" },
      finished("done"),
      start("w", "implementer", "m"),
      { kind: "text_delta", delta: "作業", jobId: "w" },
      { kind: "text", text: "作業した", jobId: "w" },
      end("w"),
      end("m"),
      { kind: "notices", jobIds: ["m"] },
    ]);
    const live = applyEvents(EMPTY_TIMELINE, events);
    const replayed = applyEvents(EMPTY_TIMELINE, events.filter((event) => event.kind !== "text_delta"));
    expect(replayed).toEqual(live);
  });
});

test("次に送るまで待たせる返事は、その印を持つ", () => {
  const timeline = applyEvents(EMPTY_TIMELINE, stamp([{ kind: "user", text: "頼む" }, { kind: "run_finished", status: "usage_limit", held: true, durationMs: 1 }]));
  expect(lastRun(timeline)).toMatchObject({ status: "usage_limit", held: true });
});

describe("右のバーに並べる仕事", () => {
  const job = (jobId: string, parentJobId?: string): EventBody => ({ kind: "job_started", jobId, botId: "researcher", description: "調査", prompt: "調べて", detached: true, parentJobId });

  test("返事をまたいで CoS が立てた仕事を始まった順に出し、bot の下の仕事は親の中に残す", () => {
    const timeline = applyEvents(
      EMPTY_TIMELINE,
      stamp([user("調べて"), started, job("manager"), job("worker", "manager"), finished("done"), user("もう1件"), started, job("second"), finished("done")]),
    );
    expect(rootJobs(timeline).map((item) => item.jobId)).toEqual(["manager", "second"]);
    expect(rootJobs(EMPTY_TIMELINE)).toEqual([]);
  });
});
