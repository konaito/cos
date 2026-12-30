import { afterAll, describe, expect, spyOn, test } from "bun:test";
import type { query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentPolicy, runTurn } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { sessionEnv } from "../src/server/env.ts";
import { letter } from "../src/server/mail.ts";
import { MessageReducer } from "../src/server/reducer.ts";
import type { EventBody } from "../src/shared/protocol.ts";

const root = mkdtempSync(join(tmpdir(), "cos-retry-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const config: Config = { ...loadConfig({ home: root, space: join(root, "space"), settingsFile: join(root, "config.json"), agentsRoot: join(import.meta.dir, "..") }), camHome: undefined, tracker: undefined, bashGuard: undefined };

// 形は、閉じたポートと偽の API に Claude Code 2.1.358 を向けて届いた文（2026-12-29）。
const init = { type: "system", subtype: "init", session_id: "s-1", model: "m", agents: [], apiKeySource: "none", mcp_servers: [] };
const retry = (attempt: number, error = "unknown", error_status: number | null = null) => ({ type: "system", subtype: "api_retry", attempt, max_retries: 15, retry_delay_ms: 500, error_status, error });
const gaveUp = (text: string, patch: object = {}) => ({ type: "assistant", error: "server_error", parent_tool_use_id: null, message: { id: "synthetic", content: [{ type: "text", text }] }, ...patch });
const connectionLost = gaveUp("API Error: Can't reach the API server (ENOTFOUND)", { api_error: "connection_failed", api_error_params: { connection: "network", connection_code: "ENOTFOUND" } });
const result = (patch: object = {}) => ({ type: "result", subtype: "success", is_error: false, result: "終わった", num_turns: 2, stop_reason: "end_turn", terminal_reason: "completed", ...patch });
const failed = (text: string, status: number | null = null) => result({ is_error: true, result: text, api_error_status: status, terminal_reason: "api_error", stop_reason: "stop_sequence" });
const toolUse = { type: "assistant", parent_tool_use_id: null, message: { id: "a1", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "gh pr create" } }] } };
const toolResult = { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } };
const said = { type: "assistant", parent_tool_use_id: null, message: { id: "a2", content: [{ type: "text", text: "終わった" }] } };

const hang = () => new Promise<never>(() => {});
const range = (count: number, ...rest: [string?, (number | null)?]) => Array.from({ length: count }, (_, index) => retry(index + 1, ...rest));

async function run(script: () => AsyncGenerator<object>, signal = new AbortController().signal) {
  const events: EventBody[] = [];
  let asked = 0;
  const ask = (() => {
    asked++;
    return script() as AsyncGenerator<SDKMessage>;
  }) as unknown as typeof query;
  const turn = await runTurn(config, { bot: "cos", policy: currentPolicy(config), letters: [letter("頼む")], signal, onEvent: (event) => events.push(event) }, { ask, graceMs: 20 });
  return { turn, events, asked: () => asked };
}

function feed(now: () => number, ...messages: object[]) {
  const reducer = new MessageReducer(now);
  let stopped = false;
  for (const message of [init, ...messages]) stopped ||= reducer.handle(message as unknown as SDKMessage).stop;
  reducer.settle();
  return { reducer, stopped, outcome: reducer.outcome };
}

const quiet = () => spyOn(console, "warn").mockImplementation(() => {});

describe("一時的なエラー", () => {
  test.each<[string, number | null]>([["unknown", null], ["server_error", 500], ["server_error", 503], ["overloaded", 529], ["unknown", 408]])("%s（HTTP %p）は、何度やり直していても CoS からは止めない", (error, status) => {
    expect(feed(Date.now, ...range(14, error, status)).stopped).toBe(false);
  });

  test("何度かやり直した後に続きから進んで終わり、道具は1回だけ呼ばれる", async () => {
    const log = quiet();
    const { turn, events, asked } = await run(async function* () {
      yield init;
      yield toolUse;
      yield toolResult;
      yield* range(9);
      yield said;
      yield result();
    });
    expect(turn.status).toBe("done");
    expect(turn.detail).toBeUndefined();
    expect(asked()).toBe(1);
    expect(events.filter((event) => event.kind === "tool_call")).toHaveLength(1);
    expect(log).toHaveBeenCalledTimes(9);
    log.mockRestore();
  });

  test("続いたら最後には止まり、回数、時間、分類、接続のコードが残る", () => {
    let clock = 0;
    const reducer = new MessageReducer(() => clock);
    for (const message of [init, ...range(15)]) reducer.handle(message as unknown as SDKMessage);
    clock = 372_000;
    reducer.handle(connectionLost as unknown as SDKMessage);
    reducer.handle(failed("API Error: Can't reach the API server (ENOTFOUND)") as unknown as SDKMessage);
    const detail = reducer.outcome!.detail!;
    expect(reducer.outcome!.status).toBe("error");
    expect(detail).toContain("15回やり直しました");
    expect(detail).toContain("6分12秒");
    expect(detail).toContain("分類 unknown");
    expect(detail).toContain("エラーの種類 connection_failed");
    expect(detail).toContain("接続のコード ENOTFOUND");
    expect(detail).toContain("HTTP 取れていない");
    expect(detail).toContain("リクエスト ID 取れていない");
  });

  test("HTTP のステータス、エラーの種類、リクエスト ID が届けば残る", () => {
    const { outcome } = feed(() => 0, ...range(2, "server_error", 500), gaveUp("API Error: 500 fake", { api_error_status: 500, api_error_type: "api_error", request_id: "req_fake" }), failed("API Error: 500 fake", 500));
    expect(outcome!.detail).toContain("HTTP 500");
    expect(outcome!.detail).toContain("エラーの種類 api_error");
    expect(outcome!.detail).toContain("リクエスト ID req_fake");
    expect(outcome!.detail).toContain("接続のコード 取れていない");
  });

  test("過負荷で Claude Code が諦めた返事にも、回数が残る", () => {
    const { outcome } = feed(() => 0, ...range(2, "overloaded", 529), gaveUp("API Error: Repeated 529", { error: "overloaded", api_error_status: 529 }));
    expect(outcome!.detail).toContain("2回やり直しました");
    expect(outcome!.detail).toContain("HTTP 529");
  });

  test("仕事が進んだら、回数と時間を数え直す", () => {
    let clock = 0;
    const reducer = new MessageReducer(() => clock);
    for (const message of [init, ...range(12), toolUse, toolResult]) reducer.handle(message as unknown as SDKMessage);
    clock = 600_000;
    for (const message of range(2)) reducer.handle(message as unknown as SDKMessage);
    clock = 603_000;
    reducer.handle(failed("API Error") as unknown as SDKMessage);
    expect(reducer.outcome!.detail).toContain("2回やり直しました（最初の失敗から3秒）");
  });

  test("進んだ後の別の失敗に、前のやり直しを足さない", () => {
    const { outcome } = feed(() => 0, ...range(3), said, { type: "result", subtype: "error_during_execution", is_error: true, errors: ["別の失敗"], num_turns: 1 });
    expect(outcome!.detail).not.toContain("やり直した");
  });

  test("待っている間に止めると、すぐ aborted で終わる", async () => {
    const log = quiet();
    const outer = new AbortController();
    const started = Date.now();
    const { turn } = await run(async function* () {
      yield init;
      yield retry(1);
      setTimeout(() => outer.abort("aborted"), 5);
      await hang();
    }, outer.signal);
    expect(turn.status).toBe("aborted");
    expect(turn.detail).toBe("止められました");
    expect(Date.now() - started).toBeLessThan(2000);
    log.mockRestore();
  });

  test("Claude Code には、上限の15回までやり直させる", () => {
    expect(sessionEnv({ CLAUDE_CODE_MAX_RETRIES: "2" }).CLAUDE_CODE_MAX_RETRIES).toBe("15");
  });
});

describe("待っても直らないエラー", () => {
  test("利用上限は、1回目で止める", () => {
    const { stopped, outcome } = feed(() => 0, retry(1, "rate_limit", 429));
    expect(stopped).toBe(true);
    expect(outcome!.status).toBe("usage_limit");
  });

  test.each<[string, number | null]>([["authentication_failed", 401], ["oauth_org_not_allowed", 403], ["billing_error", 400], ["invalid_request", 400], ["model_not_found", 404], ["unknown", 404]])("%s（HTTP %p）は、これまでどおり3回を超えたら止める", (error, status) => {
    expect(feed(() => 0, ...range(3, error, status)).stopped).toBe(false);
    const { stopped, outcome } = feed(() => 0, ...range(4, error, status));
    expect(stopped).toBe(true);
    expect(outcome!.detail).toContain(error);
    expect(outcome!.detail).toContain(`HTTP ${status}`);
    expect(outcome!.detail).toContain("3回やり直しました");
  });
});

describe("認証情報", () => {
  const secrets = ["sk-ant-example-0000", "ghp_example00000", "abc.def-token-value", "hunter2pass", "s3cretquery", "hookpathsecret", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl", "cookievalue123", "c2VjcmV0OnBhc3M="];
  const leaky = [
    "Authorization: Bearer abc.def-token-value",
    "x-api-key: sk-ant-example-0000",
    '{"cookie":"session=cookievalue123"}',
    "proxy http://user:hunter2pass@proxy.invalid:8080/ refused",
    "GET https://api.invalid/v1/messages?key=s3cretquery failed",
    "POST https://hooks.invalid/services/hookpathsecret failed",
    "token=ghp_example00000",
    "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl",
    "Basic c2VjcmV0OnBhc3M=",
  ].join("\n");

  const clean = (text: string) => {
    for (const secret of secrets) expect(text).not.toContain(secret);
  };

  test.each<[string, object[]]>([
    ["result の文", [failed(leaky)]],
    ["errors", [{ type: "result", subtype: "error_during_execution", is_error: true, errors: [leaky], num_turns: 1 }]],
    ["過負荷の返事", [gaveUp(leaky, { error: "overloaded" })]],
    ["コードの欄", [retry(1), gaveUp("x", { api_error_params: { connection_code: leaky }, api_error_type: leaky, request_id: leaky }), failed("x")]],
  ])("%s に混ざっても、残さない", (_, messages) => {
    clean(feed(() => 0, ...messages).outcome!.detail!);
  });

  test("SDK の例外の文とログにも、残さない", async () => {
    const log = quiet();
    const { turn } = await run(async function* () {
      yield init;
      yield retry(1);
      yield gaveUp(leaky, { request_id: leaky, api_error_params: { connection_code: leaky } });
      throw new Error(leaky);
    });
    clean(turn.detail!);
    clean(JSON.stringify(log.mock.calls));
    log.mockRestore();
  });

  test.each<[string, object]>([
    ["429 の result", failed(leaky, 429)],
    ["rate_limit の返事", gaveUp(leaky, { error: "rate_limit" })],
  ])("利用上限の表示に使う文（%s）にも、残さない", (_, message) => {
    const { outcome } = feed(() => 0, message);
    expect(outcome!.status).toBe("usage_limit");
    clean(outcome!.limit!.message!);
    clean(outcome!.detail!);
  });

  test("エラーの種類やホスト名は残す", () => {
    const { outcome } = feed(() => 0, failed("API Error: getaddrinfo ENOTFOUND api.anthropic.com（max_tokens: 128000）"));
    expect(outcome!.detail).toContain("getaddrinfo ENOTFOUND api.anthropic.com（max_tokens: 128000）");
  });
});
