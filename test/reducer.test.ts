import { describe, expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MessageReducer } from "../src/server/reducer.ts";
import type { EventBody } from "../src/shared/protocol.ts";

function replay(fixture: string) {
  const reducer = new MessageReducer(() => 0);
  const events: EventBody[] = [];
  let stoppedAt: number | undefined;
  const lines = readFileSync(join(import.meta.dir, "fixtures", fixture), "utf8").trim().split("\n");
  lines.forEach((line, index) => {
    if (stoppedAt !== undefined) return;
    const { events: produced, stop } = reducer.handle(JSON.parse(line) as SDKMessage);
    events.push(...produced);
    if (stop) stoppedAt = index;
  });
  return { reducer, events, stoppedAt, total: lines.length };
}

const of = <K extends EventBody["kind"]>(events: EventBody[], kind: K) =>
  events.filter((event): event is Extract<EventBody, { kind: K }> => event.kind === kind);

describe("2体を同時に呼んだ記録", () => {
  const { reducer, events, stoppedAt } = replay("sdk-two-bots.jsonl");

  test("読み込まれた agent の一覧を持つ", () => {
    expect(reducer.agents).toEqual(["char-counter", "cos", "reverser"]);
  });

  test("Agent の呼び出しは job_started になり、道具の呼び出しとしては出ない", () => {
    const started = of(events, "job_started");
    expect(started.map((job) => job.botId)).toEqual(["char-counter", "reverser"]);
    expect(started[0]!.prompt).toContain("こんにちは世界");
    expect(of(events, "tool_call").filter((call) => call.jobId === undefined)).toEqual([]);
  });

  test("CoS と bot を合わせた消費を持つ", () => {
    expect(reducer.outcome?.usage).toEqual({
      costUsd: 0.0055469099999999995,
      inputTokens: 1252,
      outputTokens: 2899,
      cacheReadTokens: 48136,
      cacheWriteTokens: 24616,
    });
  });

  test("2体めは1体めが終わる前に始まる", () => {
    const order = events.filter((event) => event.kind === "job_started" || event.kind === "job_finished").map((event) => event.kind);
    expect(order).toEqual(["job_started", "job_started", "job_finished", "job_finished"]);
  });

  test("bot の発言と道具は jobId つきで流れる", () => {
    const started = of(events, "job_started");
    for (const job of started) {
      expect(of(events, "tool_call").some((call) => call.jobId === job.jobId && call.name === "Bash")).toBe(true);
      expect(of(events, "text").some((text) => text.jobId === job.jobId)).toBe(true);
    }
  });

  test("bot の最後の報告が job_finished の reply になる", () => {
    const finished = of(events, "job_finished");
    expect(finished.map((job) => job.status)).toEqual(["done", "done"]);
    expect(finished.find((job) => job.botId === "char-counter")!.reply).toContain("7文字");
    expect(finished.find((job) => job.botId === "reverser")!.reply).toContain("fedcba");
    expect(finished[0]!.reply).not.toContain("Subagent hand-back");
  });

  test("最後は done で、止める合図は出ない", () => {
    expect(stoppedAt).toBeUndefined();
    expect(reducer.outcome?.status).toBe("done");
    expect(reducer.outcome?.text).toContain("fedcba");
  });
});

describe("利用上限の記録", () => {
  const { reducer, events, stoppedAt } = replay("sdk-usage-limit.jsonl");

  test("最初の rejected で止める合図を出す", () => {
    expect(stoppedAt).toBe(1);
    expect(events).toEqual([]);
  });

  test("戻る時刻と枠の種類を持つ", () => {
    expect(reducer.outcome?.status).toBe("usage_limit");
    expect(reducer.outcome?.limit).toMatchObject({ limitType: "five_hour", resetsAt: 1798318200 });
  });
});

describe("Agent が hook に止められた記録", () => {
  const { events } = replay("sdk-agent-denied.jsonl");

  test("失敗した委譲として残る", () => {
    const finished = of(events, "job_finished");
    expect(finished).toHaveLength(1);
    expect(finished[0]!.status).toBe("error");
    expect(finished[0]!.reply).toContain("hook error");
  });
});

describe("マネージャーがワーカーを2体呼んだ記録", () => {
  const { events } = replay("sdk-nested.jsonl");
  const started = of(events, "job_started");

  test("ワーカーの委譲は、マネージャーの委譲を親に持つ", () => {
    expect(started.map((job) => job.botId)).toEqual(["counter-manager", "char-counter", "reverser"]);
    const [manager, ...workers] = started;
    expect(manager!.parentJobId).toBeUndefined();
    expect(workers.map((job) => job.parentJobId)).toEqual([manager!.jobId, manager!.jobId]);
  });
  test("ワーカーの道具は、ワーカーの委譲に付く", () => {
    for (const worker of started.slice(1)) {
      expect(of(events, "tool_call").some((call) => call.jobId === worker.jobId && call.name === "Bash")).toBe(true);
    }
    expect(of(events, "tool_call").some((call) => call.name === "Agent")).toBe(false);
  });
  test("ワーカーが先に終わり、マネージャーが最後に終わる", () => {
    expect(of(events, "job_finished").map((job) => [job.botId, job.status])).toEqual([
      ["char-counter", "done"],
      ["reverser", "done"],
      ["counter-manager", "done"],
    ]);
  });
});

describe("ワーカーがターン数の上限で切れた記録", () => {
  const { events } = replay("sdk-nested-turn-limit.jsonl");
  test("切れた委譲は、完了ではなくターン数の上限として残る", () => {
    const finished = of(events, "job_finished").filter((job) => job.botId !== "counter-manager");
    expect(finished.map((job) => job.status)).toEqual(["max_turns", "max_turns"]);
    expect(finished[0]!.reply).toContain("turn limit");
  });
  test("一覧の外を呼んで hook に止められた委譲は、失敗として残る", () => {
    const denied = of(events, "job_finished").find((job) => job.status === "error");
    expect(denied?.botId).toBe("counter-manager");
    expect(denied?.reply).toContain("CoS の決まりで止めた");
  });
});

describe("途中までの成果", () => {
  const agentCall = (id: string, bot: string, parent: string | null) => ({
    type: "assistant",
    parent_tool_use_id: parent,
    message: { content: [{ type: "tool_use", id, name: "Agent", input: { subagent_type: bot, description: `${bot}の仕事`, prompt: "p" } }] },
  });
  const bash = (id: string, command: string) => ({
    type: "assistant",
    parent_tool_use_id: "w",
    message: { content: [{ type: "text", text: "PR を出す" }, { type: "tool_use", id, name: "Bash", input: { command } }] },
  });
  const result = (id: string, content: string) => ({ type: "user", parent_tool_use_id: "w", message: { content: [{ type: "tool_result", tool_use_id: id, content }] } });

  test("走っている委譲の最後の発言と、作った PR と worktree を持つ", () => {
    const reducer = new MessageReducer(() => 0);
    const messages = [
      agentCall("m", "dev-manager", null),
      agentCall("w", "implementer", "m"),
      bash("b1", "git -C ~/Documents/x worktree add -b 1-fix ~/Documents/x.wt/fix origin/main"),
      result("b1", "HEAD is now at abc"),
      bash("b2", "gh pr create --body-file /tmp/b.md"),
      result("b2", "https://github.com/alice/x/pull/7"),
      bash("b3", "gh pr list"),
      result("b3", "https://github.com/alice/x/pull/3"),
    ];
    for (const message of messages) reducer.handle(message as unknown as SDKMessage);
    const note = reducer.progressNote();
    expect(note).toContain("implementer（implementerの仕事）: PR を出す");
    expect(note).toContain("https://github.com/alice/x/pull/7");
    expect(note).toContain("~/Documents/x.wt/fix");
    expect(note).not.toContain("pull/3");
  });
  test("走っている委譲が無ければ空", () => expect(new MessageReducer().progressNote()).toBe(""));
});

describe("途中で止まったとき", () => {
  test("開いたままの委譲を、止まった理由つきで閉じる", () => {
    const reducer = new MessageReducer(() => 0);
    const lines = readFileSync(join(import.meta.dir, "fixtures", "sdk-two-bots.jsonl"), "utf8").trim().split("\n");
    for (const line of lines.slice(0, 12)) reducer.handle(JSON.parse(line) as SDKMessage);
    const closed = reducer.closeOpenJobs("timeout", "時間の上限に達した");
    expect(closed.map((event) => event.kind)).toEqual(["job_finished", "job_finished"]);
    expect(closed.every((event) => event.kind === "job_finished" && event.status === "timeout")).toBe(true);
    expect(reducer.closeOpenJobs("timeout", "")).toEqual([]);
  });
});

describe("認証の種類", () => {
  test("API 鍵で動こうとしたら止める", () => {
    const reducer = new MessageReducer();
    const init = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "sdk-usage-limit.jsonl"), "utf8").split("\n")[0]!);
    const { stop } = reducer.handle({ ...init, apiKeySource: "ANTHROPIC_API_KEY" } as SDKMessage);
    expect(stop).toBe(true);
    expect(reducer.outcome?.status).toBe("error");
    expect(reducer.outcome?.detail).toContain("API 鍵では動かさない");
  });
});
