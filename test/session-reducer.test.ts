import { describe, expect, test } from "bun:test";
import type { SDKAssistantMessageError, SDKMessage, SDKStartupFailureReason, TerminalReason } from "@anthropic-ai/claude-agent-sdk";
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

  // 型に値が増えたら typecheck が落ちる。
  const startupReasons: Record<SDKStartupFailureReason, true> = {
    org_pin_api_key_conflict: true, provider_not_allowed: true, org_verify_failed: true, org_pin_mismatch: true, managed_settings_invalid: true,
    remote_settings_required_unavailable: true, gateway_signin_required: true, gateway_access_denied: true, proxy_invalid: true, temp_dir_unusable: true,
    cwd_unavailable: true, shell_tool_missing: true, session_held_by_background: true, worktree_resume_refused: true, worktree_unverified: true,
    cli_version_too_old: true, bypass_root: true, org_config_required_unavailable: true, org_config_refused: true, sandbox_required_unavailable: true,
    initialize_not_first: true, config_file_invalid: true, managed_settings_not_delivered: true, initialize_fields_not_delivered: true,
    sideload_flags_disabled: true, resume_target_not_found: true, consumer_terms_review_in_terminal: true, consumer_terms_accept_on_web: true, org_signin_ended: true,
  };

  test.each(Object.keys(startupReasons))("始められなかった理由 %s と errors を持つ", (startup_failure_reason) => {
    const { outcome } = feed(failure("error_during_execution", { startup_failure_reason, errors: ["No conversation found"] }));
    expect(outcome?.detail).toContain(startup_failure_reason);
    expect(outcome?.detail).toContain("No conversation found");
  });

  test("is_error で本文が空でも、説明が残る", () => {
    const { outcome } = feed(success({ is_error: true, result: "", api_error_status: 500, terminal_reason: "api_error" }));
    expect(outcome?.status).toBe("error");
    expect(outcome?.detail).toContain("500");
  });

  test("is_error の 429 は、利用上限にする", () => {
    const { outcome } = feed(success({ is_error: true, result: "", api_error_status: 429, terminal_reason: "api_error" }));
    expect(outcome?.status).toBe("usage_limit");
    expect(outcome?.detail).toContain("429");
  });
});

describe("success でも仕事を終えていない", () => {
  test.each(["refusal", "max_tokens", "model_context_window_exceeded"])("stop_reason が %s ならエラーにする", (stop_reason) => {
    const { outcome } = feed(success({ stop_reason }));
    expect(outcome).toMatchObject({ status: "error", text: "答え" });
    expect(outcome?.detail).toContain(stop_reason);
  });

  // completed と、こちらから止めたとき（session-turn.test.ts）と、ターミナルの操作の値を除く全部。型に値が増えたら typecheck が落ちる。
  const unfinished: Record<Exclude<TerminalReason, "completed" | "max_turns" | "aborted_streaming" | "aborted_tools" | "background_requested">, true> = {
    blocking_limit: true, rapid_refill_breaker: true, prompt_too_long: true, image_error: true, model_error: true, api_error: true,
    malformed_tool_use_exhausted: true, stop_hook_prevented: true, hook_stopped: true, tool_deferred: true, tool_deferred_unavailable: true,
    conversation_ended: true, budget_exhausted: true, five_hour_line_reached: true, structured_output_retry_exhausted: true, turn_setup_failed: true,
  };

  test.each(Object.keys(unfinished))("terminal_reason が %s ならエラーにする", (terminal_reason) => {
    const { outcome } = feed(success({ terminal_reason }));
    expect(outcome?.status).toBe("error");
    expect(outcome?.detail).toContain(terminal_reason);
  });

  test("terminal_reason が max_turns なら、ターン数の上限になる", () => {
    expect(feed(success({ terminal_reason: "max_turns" })).outcome?.status).toBe("max_turns");
  });

  test.each(["blocking_limit", "prompt_too_long"])("長すぎて続けられない %s は、新しい会話で頼むよう書く", (terminal_reason) => {
    expect(feed(success({ terminal_reason })).outcome?.detail).toContain("新しい会話で頼み直す");
  });

  test.each(["end_turn", "stop_sequence", "tool_use"])("stop_reason が %s なら done", (stop_reason) => {
    expect(feed(success({ stop_reason })).outcome?.status).toBe("done");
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

  test.each([
    ["api_retry", retry("rate_limit")],
    ["assistant の error", said("rate_limit", "API Error")],
  ])("rate_limit（%s）は、利用上限としてすぐ止める", (_, message) => {
    const { stopped, outcome } = feed(message);
    expect(stopped).toBe(true);
    expect(outcome?.status).toBe("usage_limit");
  });

  const transient: [SDKAssistantMessageError, number | null][] = [["server_error", 500], ["unknown", null]];
  test.each(transient)("%s（HTTP %p）の再試行も、3回までは待ち、超えたら止める", (error, error_status) => {
    expect(feed({ ...retry(error, 3), error_status }).stopped).toBe(false);
    const { stopped, outcome } = feed({ ...retry(error, 4), error_status });
    expect(stopped).toBe(true);
    expect(outcome?.status).toBe("error");
    expect(outcome?.detail).toContain(error);
  });

  test("rate_limit の再試行に usage_limit があれば、戻る時刻と枠を持つ", () => {
    const { outcome } = feed({ ...retry("rate_limit"), usage_limit: { rate_limit_type: "five_hour", resets_at: 1798318200 } });
    expect(outcome?.limit).toMatchObject({ limitType: "five_hour", resetsAt: 1798318200 });
  });

  test.each(["authentication_failed", "oauth_org_not_allowed", "account_on_hold", "verification_required", "billing_error", "invalid_request", "model_not_found", "cloud_credential_error"])("%s は、次にできることを添えて止める", (error) => {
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

  test("利用者の MCP サーバーが認証待ちや失敗でも、止めない", () => {
    expect(feed({ ...init, mcp_servers: [{ name: "cos", status: "connected" }, { name: "mine", status: "needs-auth" }, { name: "other", status: "failed" }] }).stopped).toBe(false);
  });
  test("接続中（pending）では止めない", () => {
    expect(feed({ ...init, mcp_servers: [{ name: "cos", status: "pending" }] }).stopped).toBe(false);
  });

  test("モデルが断って、言い直しも無いときはエラーになる", () => {
    const { outcome } = feed({ type: "system", subtype: "model_refusal_no_fallback", content: "断った理由" }, success());
    expect(outcome?.status).toBe("error");
    expect(outcome?.detail).toContain("断った理由");
  });

  test.each(["ENOSPC", "EDQUOT"])("記録を書けなかった（%s）ときは、成功した返事でも知らせる", (error_code) => {
    const { outcome } = feed({ type: "system", subtype: "session_writes_lost", error_code, lost: ["transcript"] }, success());
    expect(outcome).toMatchObject({ status: "error", text: "答え" });
    expect(outcome?.detail).toContain(error_code);
    expect(outcome?.detail).toContain("ディスクの空き");
  });

  test("hook が断った道具は、失敗した結果として出る", () => {
    const reducer = new MessageReducer(() => 0);
    const denied = { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "t-1", is_error: true, content: "hook error: 止めた" }] } };
    expect(reducer.handle(denied as unknown as SDKMessage).events).toEqual([{ kind: "tool_result", id: "t-1", output: "hook error: 止めた", isError: true }]);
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
