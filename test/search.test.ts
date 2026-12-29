import { afterAll, describe, expect, test } from "bun:test";
import type { query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { createFetch } from "../src/server/http.ts";
import { ConversationSearch, digestOf, hitsFrom, materialFor, type Candidate } from "../src/server/search.ts";
import type { ConversationSummary, LogEvent } from "../src/shared/protocol.ts";
import { ROOT } from "./support.ts";

const root = mkdtempSync(join(tmpdir(), "cos-search-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let seq = 0;
const event = (body: object) => ({ seq: ++seq, at: "2026-01-01T00:00:00.000Z", ...body }) as LogEvent;
const at = "2026-01-02T00:00:00.000Z";
const summary = (id: string, title: string): ConversationSummary => ({ id, title, createdAt: at, updatedAt: at, running: false, replying: false });

function place(name: string, logs: Record<string, object[]>): Config {
  const home = join(root, name);
  mkdirSync(join(home, "conversations"), { recursive: true });
  for (const [id, bodies] of Object.entries(logs)) writeFileSync(join(home, "conversations", `${id}.jsonl`), bodies.map((body) => `${JSON.stringify(event(body))}\n`).join(""));
  return { ...loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), agentsRoot: ROOT }), camHome: undefined };
}

const init = { type: "system", subtype: "init", session_id: "s", model: "m", agents: [], apiKeySource: "none", mcp_servers: [] };
const done = (result: string) => ({ type: "result", subtype: "success", is_error: false, result, num_turns: 1 });
function answering(messages: object[], seen: { prompt: string; options: unknown }[] = []) {
  return ((request: { prompt: string; options: unknown }) => {
    seen.push(request);
    return (async function* () {
      yield* messages as SDKMessage[];
    })();
  }) as unknown as typeof query;
}

const LOGS = {
  a: [{ kind: "user", text: "メモのアプリが勝手に立ち上がる" }, { kind: "text", text: "ログイン項目を確かめる" }],
  b: [{ kind: "user", text: "家計簿の取り込み" }, { kind: "text", text: "botの中の文", jobId: "j" }, { kind: "job_started", jobId: "j", botId: "x", description: "CSVを直す", prompt: "依頼の全文" }],
};
const LIST = [summary("a", "起動の設定"), summary("b", "家計簿"), summary("empty", "新しい会話")];

describe("会話の AI 検索", () => {
  test("番号を会話の ID と題に戻し、道具も記録も持たせず、会話の置き場を変えない", async () => {
    const config = place("ok", LOGS);
    const dir = join(config.home, "conversations");
    const snapshot = () => readdirSync(dir).map((file) => [file, statSync(join(dir, file)).mtimeMs, readFileSync(join(dir, file), "utf8")]);
    const before = snapshot();
    const seen: { prompt: string; options: unknown }[] = [];
    const search = new ConversationSearch(config, { ask: answering([init, done("2|表の取り込みの話\n9|無い番号\n2|重複")], seen) });
    expect(await search.search(LIST, "表を読み込む件")).toEqual({ status: "ok", hits: [{ id: "b", title: "家計簿", reason: "表の取り込みの話" }], searched: 2, total: 2 });
    expect(seen[0]!.options).toMatchObject({ tools: [], mcpServers: {}, strictMcpConfig: true, settingSources: [], persistSession: false, maxTurns: 1, permissionMode: "dontAsk" });
    expect(seen[0]!.prompt).toContain("<query>表を読み込む件</query>");
    expect(seen[0]!.prompt).toContain("仕事: CSVを直す");
    expect(seen[0]!.prompt).not.toContain("botの中の文");
    expect(seen[0]!.prompt).not.toContain("依頼の全文");
    expect(snapshot()).toEqual(before);
  });

  test("当たる会話が無い答えは空、形の違う答えは失敗にする", async () => {
    const config = place("none", LOGS);
    expect(await new ConversationSearch(config, { ask: answering([init, done("NONE")]) }).search(LIST, "x")).toMatchObject({ status: "ok", hits: [] });
    expect(await new ConversationSearch(config, { ask: answering([init, done("たぶん家計簿です")]) }).search(LIST, "x")).toMatchObject({ status: "error" });
  });

  test("利用上限は1回だけ呼んで知らせる", async () => {
    const seen: { prompt: string; options: unknown }[] = [];
    const limited = answering([init, { type: "rate_limit_event", rate_limit_info: { status: "rejected" } }, done("1|x")], seen);
    expect(await new ConversationSearch(place("limit", LOGS), { ask: limited }).search(LIST, "x")).toMatchObject({ status: "usage_limit" });
    expect(seen).toHaveLength(1);
  });

  test("時間の上限で呼び出しを止める", async () => {
    let aborted = false;
    const hanging = (({ options }: { options: { abortController: AbortController } }) =>
      (async function* () {
        await new Promise((_, reject) =>
          options.abortController.signal.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          }),
        );
      })()) as unknown as typeof query;
    expect(await new ConversationSearch(place("slow", LOGS), { ask: hanging, timeoutMs: 50 }).search(LIST, "x")).toMatchObject({ status: "timeout" });
    expect(aborted).toBe(true);
  });

  test("画面が取りやめたら、呼び出しを止める", async () => {
    const leaving = new AbortController();
    let aborted = false;
    const hanging = (({ options }: { options: { abortController: AbortController } }) =>
      (async function* () {
        const stopped = new Promise((_, reject) =>
          options.abortController.signal.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          }),
        );
        leaving.abort();
        await stopped;
      })()) as unknown as typeof query;
    expect(await new ConversationSearch(place("leave", LOGS), { ask: hanging }).search(LIST, "x", leaving.signal)).toMatchObject({ status: "error" });
    expect(aborted).toBe(true);
  });

  test("Claude Code を起動できないときは、使えないと返す", async () => {
    const broken = (() => {
      throw new Error("spawn ENOENT");
    }) as unknown as typeof query;
    expect(await new ConversationSearch(place("broken", LOGS), { ask: broken }).search(LIST, "x")).toMatchObject({ status: "unavailable" });
  });
});

test("鍵の形の行は AI に渡さず、認証情報らしい理由は返さない", () => {
  const key = `sk-${"a1".repeat(20)}`;
  const digest = digestOf([event({ kind: "user", text: `鍵は ${key}` }), event({ kind: "user", text: "設定の話" })]);
  expect(digest.owner).toEqual(["持ち主: 設定の話"]);
  const searched: Candidate[] = ["a", "b"].map((id) => ({ id, title: id, updatedAt: at, digest }));
  expect(hitsFrom(`1|鍵は ${key}\n2|値は Zm9vYmFyYmF6cXV4MTIzNDU2`, searched)!.map((hit) => hit.reason)).toEqual(["", ""]);
});

test("会話が増えても長くなっても、渡す量は上限を超えない", () => {
  const digest = { owner: Array.from({ length: 100 }, (_, i) => `持ち主: ${i}${"あ".repeat(190)}`), others: Array.from({ length: 100 }, () => `CoS: ${"い".repeat(190)}`) };
  const many = Array.from({ length: 1000 }, (_, i): Candidate => ({ id: `${i}`, title: "題", updatedAt: at, digest }));
  const { material, searched } = materialFor(many);
  expect(material.length).toBeLessThan(140_000);
  expect(searched.length).toBeLessThan(1000);
  expect(materialFor(many.slice(0, 2)).material).toContain("（中略）");
});

test("画面の口は、空と長すぎる問いを断り、会話が無ければ呼ばずに空を返す", async () => {
  const config = place("http", {});
  const app = new App(config);
  const fetch = createFetch(app, join(config.home, "web"));
  const host = `127.0.0.1:${config.port}`;
  const post = (query: string, origin = `http://${host}`) => fetch(new Request(`http://${host}/api/search`, { method: "POST", headers: { host, origin, "content-type": "application/json" }, body: JSON.stringify({ query }) }));
  expect((await post(" ")).status).toBe(400);
  expect((await post("あ".repeat(201))).status).toBe(400);
  expect((await post("x", "https://example.com")).status).toBe(403);
  expect(await (await post("x")).json()).toEqual({ status: "ok", hits: [], searched: 0, total: 0 });
});
