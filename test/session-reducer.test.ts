import { describe, expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { MessageReducer } from "../src/server/reducer.ts";

const init = { type: "system", subtype: "init", session_id: "s-1", model: "m", agents: [], apiKeySource: "none", mcp_servers: [] };
const success = (patch: object = {}) => ({ type: "result", subtype: "success", is_error: false, result: "答え", num_turns: 1, stop_reason: "end_turn", terminal_reason: "completed", ...patch });
const failure = (subtype: string, patch: object = {}) => ({ type: "result", subtype, is_error: true, errors: [], num_turns: 3, stop_reason: null, ...patch });
const said = (error: string, text: string) => ({ type: "assistant", error, parent_tool_use_id: null, message: { id: "a", content: [{ type: "text", text }] } });
const retry = (error: string, attempt = 1) => ({ type: "system", subtype: "api_retry", error, attempt, max_retries: 10, error_status: 529 });
const delta = (text: string) => ({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text } } });

function feed(...messages: object[]) {
  const reducer = new MessageReducer(() => 0);
  let stopped = false;
  for (const message of [init, ...messages]) {
    stopped ||= reducer.handle(message as unknown as SDKMessage).stop;
  }
  reducer.settle();
  return { reducer, stopped, outcome: reducer.outcome };
}

describe("result の subtype", () => {
  test.each([
    ["error_during_execution", "実行中にエラー"],
    ["error_max_budget_usd", "予算の上限"],
    ["error_max_structured_output_retries", "決まった形の出力"],
    ["error_from_a_newer_version", "エラーで終わった"],
  ])("%s は、何が起きたかを持つエラーになる", (subtype, words) => {
    const { outcome } = feed(failure(subtype));
    expect(outcome?.status).toBe("error");
    expect(outcome?.detail).toContain(words);
    expect(outcome?.detail).toContain(subtype);
  });

  test("error_max_turns はターン数の上限になる", () => {
    expect(feed(failure("error_max_turns")).outcome?.status).toBe("max_turns");
  });

  test("errors が無くても落ちない", () => {
    expect(feed(failure("error_during_execution", { errors: undefined })).outcome?.status).toBe("error");
  });

  test("始められなかった理由を持つ", () => {
    const { outcome } = feed(failure("error_during_execution", { startup_failure_reason: "resume_target_not_found", errors: ["No conversation found"] }));
    expect(outcome?.detail).toContain("resume_target_not_found");
    expect(outcome?.detail).toContain("No conversation found");
  });

  test("is_error で本文が空でも、説明が残る", () => {
    const { outcome } = feed(success({ is_error: true, result: "", api_error_status: 500, terminal_reason: "api_error" }));
    expect(outcome?.status).toBe("error");
    expect(outcome?.detail).toContain("500");
  });
});

describe("success でも仕事を終えていない", () => {
  test.each(["refusal", "max_tokens", "model_context_window_exceeded"])("stop_reason が %s ならエラーにする", (stop_reason) => {
    const { outcome } = feed(success({ stop_reason }));
    expect(outcome).toMatchObject({ status: "error", text: "答え" });
    expect(outcome?.detail).toContain(stop_reason);
  });

  test.each(["blocking_limit", "rapid_refill_breaker", "prompt_too_long", "hook_stopped", "stop_hook_prevented", "turn_setup_failed", "conversation_ended"])("terminal_reason が %s ならエラーにする", (terminal_reason) => {
    const { outcome } = feed(success({ terminal_reason }));
    expect(outcome?.status).toBe("error");
    expect(outcome?.detail).toContain(terminal_reason);
  });

  test("terminal_reason が無い success は done のまま", () => {
    expect(feed(success({ terminal_reason: undefined })).outcome?.status).toBe("done");
  });
});

describe("assistant の error と API の再試行", () => {
  test("過負荷（529）は利用上限にしない。3回までは Claude Code の再試行を待つ", () => {
    expect(feed(retry("overloaded")).stopped).toBe(false);
    const { stopped, outcome } = feed(retry("overloaded", 4));
    expect(stopped).toBe(true);
    expect(outcome?.status).toBe("error");
    expect(outcome?.detail).toContain("利用上限ではない");
  });

  test("再試行をやめた過負荷の返事は、エラーになる", () => {
    expect(feed(said("overloaded", "API Error: Repeated 529")).outcome?.status).toBe("error");
  });

  test("rate_limit は、利用上限としてすぐ止める", () => {
    expect(feed(retry("rate_limit")).outcome?.status).toBe("usage_limit");
  });

  test("rate_limit の再試行に usage_limit があれば、戻る時刻と枠を持つ", () => {
    const { outcome } = feed({ ...retry("rate_limit"), usage_limit: { rate_limit_type: "five_hour", resets_at: 1798318200 } });
    expect(outcome?.limit).toMatchObject({ limitType: "five_hour", resetsAt: 1798318200 });
  });

  test.each(["authentication_failed", "billing_error", "account_on_hold", "model_not_found", "invalid_request"])("%s は、次にできることを添えて止める", (error) => {
    const { stopped, outcome } = feed(said(error, "API Error"));
    expect(stopped).toBe(true);
    expect(outcome?.detail).toContain(error);
    expect(outcome!.detail!.split("\n").length).toBeGreaterThan(1);
  });

  test.each(["server_error", "max_output_tokens", "unknown"])("%s は止めず、result で決める", (error) => {
    expect(feed(said(error, "API Error")).stopped).toBe(false);
    expect(feed(said(error, "API Error"), success()).outcome?.status).toBe("done");
  });
});

describe("system の知らせ", () => {
  test.each(["failed", "needs-auth", "disabled"])("道具の接続が %s なら止める", (status) => {
    const { stopped, outcome } = feed({ ...init, mcp_servers: [{ name: "cos", status }] });
    expect(stopped).toBe(true);
    expect(outcome?.detail).toContain("cos");
  });

  test("接続中（pending）では止めない", () => {
    expect(feed({ ...init, mcp_servers: [{ name: "cos", status: "pending" }] }).stopped).toBe(false);
  });

  test("モデルが断って、言い直しも無いときはエラーになる", () => {
    const { outcome } = feed({ type: "system", subtype: "model_refusal_no_fallback", content: "断った理由" }, success());
    expect(outcome?.status).toBe("error");
    expect(outcome?.detail).toContain("断った理由");
  });

  test("記録を書けなかったときは、成功した返事でも知らせる", () => {
    const { outcome } = feed({ type: "system", subtype: "session_writes_lost", error_code: "ENOSPC", lost: ["transcript"] }, success());
    expect(outcome).toMatchObject({ status: "error", text: "答え" });
    expect(outcome?.detail).toContain("ENOSPC");
  });

  test("圧縮に失敗して返事も失敗したら、理由を添える", () => {
    const failed = { type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: "too big" };
    expect(feed(failed, failure("error_during_execution")).outcome?.detail).toContain("too big");
    expect(feed(failed, success()).outcome?.status).toBe("done");
  });

  test("知らない種類と subtype は、読み飛ばす", () => {
    const { outcome, stopped } = feed({ type: "brand_new" }, { type: "system", subtype: "brand_new" }, success());
    expect(stopped).toBe(false);
    expect(outcome?.status).toBe("done");
  });
});

describe("流れかけの文", () => {
  test("発言として届く前の文を取り出せる", () => {
    const { reducer } = feed(delta("途中"), delta("まで"));
    expect(reducer.flushDrafts()).toEqual([{ kind: "text", text: "途中まで" }]);
    expect(reducer.flushDrafts()).toEqual([]);
  });

  test("発言として届いた分と、始め直す前の分は取り出さない", () => {
    const whole = { type: "assistant", parent_tool_use_id: null, message: { id: "a", content: [{ type: "text", text: "全部" }] } };
    expect(feed(delta("全部"), whole).reducer.flushDrafts()).toEqual([]);
    const restart = { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } };
    expect(feed(delta("捨てる"), restart, delta("残る")).reducer.flushDrafts()).toEqual([{ kind: "text", text: "残る" }]);
  });
});
