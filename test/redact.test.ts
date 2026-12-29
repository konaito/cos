import { describe, expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { ApiFailure } from "../src/server/apifailure.ts";
import { redact } from "../src/server/redact.ts";
import { MessageReducer } from "../src/server/reducer.ts";

const V = "exampleValue01";
const W = "exampleValue02";

const names = ["FOO_TOKEN", "DB_PASSWORD", "AWS_SECRET_ACCESS_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "PGPASSWORD", "SECRET_KEY_2", "foo.api-key", "accessToken", "refreshToken", "clientSecret", "APIKey", "apiKey", "x-auth-token", "privateKey", "Password", "passwd", "credentials", "X-Amz-Signature", "sig"];
const pairs: ((name: string) => string)[] = [
  (name) => `${name}=${V}`,
  (name) => `${name}="${V} ${W}"`,
  (name) => `${name}: '${V}'`,
  (name) => `"${name}": "${V}"`,
  (name) => `{"message":"{\\"${name}\\":\\"${V}\\"}"}`,
  (name) => `${name} => \`${V}\``,
  (name) => `${name} = ${V},${W}`,
  (name) => `${name}=${V};${W}&${W}`,
];

const shapes = [
  ...names.flatMap((name) => pairs.map((pair) => pair(name))),
  `--token ${V}`,
  `--token=${V}`,
  `--api-key "${V} ${W}"`,
  `--client-secret\t${V}`,
  `--PASSWORD ${V},${W}`,
  `-token ${V}`,
  `curl -u admin:${V} failed`,
  `curl --user "admin:${V}" failed`,
  `GET host/v1?key=${V} failed`,
  `GET host/v1?page=2&sig=${V} failed`,
  `GET /v1/messages?sig=${V}`,
  `GET api.invalid/v1?KEY=${V}`,
  `POST hooks.invalid/services/${V} failed`,
  `connect //user:${V}@host failed`,
  `connect //user:${V}/${W}@host failed`,
  `proxy user:${V}@proxy:8080 refused`,
  `proxy user:${V}@${W}@proxy.invalid:8080`,
  `proxy :${V}@10.0.0.1:8080`,
  `proxy http://user:${V}#${W}@proxy.invalid/`,
  `https://h.invalid/p/(x)/${V}`,
  `https://h.invalid/p/'x'/${V}`,
  `(https://h.invalid/a(b)c/${V})`,
  `HTTPS://H.INVALID/${V}`,
  `HTTP_AUTHORIZATION=${V}`,
  `X_sk-example-00000000-${V}`,
  `prefix_ghp_${V}`,
  `key_AKIAEXAMPLE`,
  `_eyJleGFtcGxl.${V}.${W}`,
  `HDR_Bearer ${V}`,
  `API_TOKENS=${V},${W}`,
  `access_token%3D${V}`,
  `token == "${V}"`,
  `token === '${V}'`,
  `password != ${V}`,
  `token := ${V}`,
  `GET /cb?code=4/0A${V}`,
  `GET host/cb?state=x&code=9${V}`,
  `"tokens": ["${V}", "${W}"]`,
  `password=[${V}]`,
  `"secret": {"value": "${V}"}`,
  `"token": {"a]": {"b": "${V}"}, "c": "${W}"}`,
  `host/v1?key="${V}"`,
  `host/v1?key='${V} ${W}'`,
  `https://h.invalid/v1?key="${V}"`,
  `API_TOKEN_PROD=${V}`,
  `auth_token_v2=${V}`,
  `SECRET_KEY_BASE=${V}`,
  `SMTP_PASS=${V}`,
  `https://h.invalid/a<b>/${V}`,
  `https://h.invalid/a"b/${V}`,
  `h.invalid/a<b>/${V}`,
];

describe("認証情報を伏せる", () => {
  test.each(shapes)("%s", (shape) => {
    const done = redact(`API Error: ${shape}`);
    for (const secret of [V, W, "AKIAEXAMPLE"]) expect(done).not.toContain(secret);
    expect(redact(done)).toBe(done);
  });

  test.each([
    "API Error: Can't reach the API server (ENOTFOUND)",
    "getaddrinfo ENOTFOUND api.anthropic.com（max_tokens: 128000）",
    "connect ECONNREFUSED 127.0.0.1:443",
    'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"},"request_id":"req_011CexampleExampleExample"}',
    "OAuth token has expired. Please run /login",
    "prompt is too long: 210000 tokens > 200000 maximum",
    'input_tokens: 5, output_tokens=7, "cache_read_input_tokens": 0, max_tokens: 128000',
    "token_type: bearer、token_count: 3、idempotency_key: abc、session_id: s-1",
    "status=529 code=overloaded_error request_id=req_example",
    "authentication_failed のエラーが3回のやり直しでも直らないので停止した",
    "git@github.com:example/repo.git: npm:react@18.2.0 at src/server/reducer.ts:12:3",
    "messages.0.content.1.thinking.signature: Field required",
    "error.signature: Invalid",
    "bypass: true、compass=north、tokens: [1, 2]、secrets: {}",
    'GET /v1?code=401&status=529 {"url":"https://api.invalid","status":401} <https://api.invalid>',
    "max_tokens: Field required",
    "thinking.budget_tokens: Input should be greater than or equal to 1024",
    '{"type":"invalid_request_error","message":"max_tokens: Field required"}',
  ])("エラーの中身は残す: %s", (text) => {
    expect(redact(text)).toBe(text);
  });

  test.each([
    [`token=${V}&code=401`, "token=[伏せた]&code=401"],
    [`password=${V}, status: 500`, "password=[伏せた], status: 500"],
    [`{"accessToken":"${V}","status":401}`, '{"accessToken":"[伏せた]","status":401}'],
    [`(token=${V}) ENOTFOUND`, "(token=[伏せた]) ENOTFOUND"],
    [`GET https://api.invalid:443/v1/${V} 503 (request_id: req_example)`, "GET https://api.invalid:443/[伏せた] 503 (request_id: req_example)"],
    [`GET api.invalid/v1/${V} 503`, "GET api.invalid/[伏せた] 503"],
    [`proxy user:${V}@proxy.invalid:8080 ECONNREFUSED`, "proxy [伏せた]@proxy.invalid:8080 ECONNREFUSED"],
    [`error: token=${V}`, "error: token=[伏せた]"],
  ])("秘密の部分だけを伏せる: %s", (text, expected) => {
    expect(redact(text)).toBe(expected);
  });

  test.each(["a", "a.", "a:", "x-", "//a:", ",a:", "a<", "token={", "?a=\"", "sig=", "://", "tokens="])("%s の長いくり返しでも、すぐ返る", (unit) => {
    const started = performance.now();
    redact(unit.repeat(40_000 / unit.length));
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("エラーのコードの1行は、もう一度通しても変わらない", () => {
    const failure = new ApiFailure(() => 0);
    failure.refused({ error: "server_error", api_error_status: 500, api_error_type: "api_error", api_error_params: { connection_code: "ECONNRESET" }, request_id: "req_011CexampleExampleExample" });
    const line = failure.describe()!;
    expect(redact(line)).toBe(line);
  });
});

const leaky = [`FOO_TOKEN=${V}`, `"accessToken": "${V}"`, `host/v1?key=${V}`, `user:${V}@proxy:8080`, `https://h.invalid/p/(x)/${V}`, `token=a,${V}`, `--token ${V}`].join("\n");
const init = { type: "system", subtype: "init", session_id: "s-1", model: "m", agents: [], apiKeySource: "none", mcp_servers: [] };
const refusal = (error: string) => ({ type: "assistant", error, parent_tool_use_id: null, message: { id: "synthetic", content: [{ type: "text", text: leaky }] } });
const failed = (status: number | null) => ({ type: "result", subtype: "success", is_error: true, result: leaky, api_error_status: status, num_turns: 1, terminal_reason: "api_error" });

test.each<[string, object]>([
  ["result の文", failed(null)],
  ["429", failed(429)],
  ["認証エラーの返事", refusal("authentication_failed")],
  ["5xx の返事", refusal("server_error")],
])("%s の経路にも、残さない", (_, message) => {
  const reducer = new MessageReducer(() => 0);
  for (const one of [init, message, ...("result" in message ? [] : [failed(null)])]) reducer.handle(one as unknown as SDKMessage);
  reducer.settle();
  expect(JSON.stringify(reducer.outcome)).not.toContain(V);
});

test.each(["github_pat_example", "AKIAEXAMPLE", "ASIAEXAMPLE", "xoxb-example", "sk-example", "ghp_example", "eyJexample", "x.ghp_example00000000"])("コードの欄の %s は出さない", (value) => {
  const failure = new ApiFailure(() => 0);
  failure.refused({ api_error_type: value, api_error_params: { connection_code: value }, request_id: value });
  expect(failure.describe()).not.toContain(value);
});

test.each(["ECONNRESET", "UND_ERR_SOCKET", "connection_failed", "req_011CexampleExampleExample"])("コードの欄の %s は残す", (value) => {
  const failure = new ApiFailure(() => 0);
  failure.refused({ api_error_type: value });
  expect(failure.describe()).toContain(value);
});
