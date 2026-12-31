import { afterAll, describe, expect, test } from "bun:test";
import type { query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { createFetch } from "../src/server/http.ts";
import type { Candidate, Digest } from "../src/server/search.ts";
import { threadsFor, ThreadSuggester, verdictFrom } from "../src/server/suggest.ts";
import { SUGGEST_PATH, THREAD_LIMIT } from "../src/shared/launcher.ts";
import type { ConversationSummary } from "../src/shared/protocol.ts";
import { ROOT } from "./support.ts";

const root = mkdtempSync(join(tmpdir(), "cos-suggest-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const at = "2026-01-02T00:00:00.000Z";
const summary = (id: string, title: string): ConversationSummary => ({ id, title, createdAt: at, updatedAt: at, running: false, replying: false });
const config = (name: string): Config => ({ ...loadConfig({ home: join(root, name), space: join(root, name, "space"), settingsFile: join(root, name, "config.json"), agentsRoot: ROOT }), camHome: undefined });

const LIST = [summary("garden", "庭の水やりの予定"), summary("ledger", "家計簿の取り込み"), summary("empty", "新しい会話")];
const DIGESTS: Record<string, Digest> = {
  garden: { owner: ["持ち主: 庭の水やりを毎日18時にして"], others: ["CoS: 18時に設定した"] },
  ledger: { owner: ["持ち主: 家計簿のCSVを取り込んで"], others: [] },
};
const digest = async (id: string) => DIGESTS[id];
const candidates: Candidate[] = LIST.slice(0, 2).map((one) => ({ id: one.id, title: one.title, updatedAt: at, digest: DIGESTS[one.id]! }));

const init = { type: "system", subtype: "init", session_id: "s", model: "m", agents: [], apiKeySource: "none", mcp_servers: [] };
const done = (result: string) => ({ type: "result", subtype: "success", is_error: false, result, num_turns: 1 });
type Seen = { prompt: string; options: { abortController: AbortController } };
function answering(messages: object[], seen: Seen[] = []) {
  return ((request: Seen) => {
    seen.push(request);
    return (async function* () {
      yield* messages as SDKMessage[];
    })();
  }) as unknown as typeof query;
}

describe("送り先の候補", () => {
  test("続きだと言える会話は best にし、近いだけの会話は near にする", async () => {
    const seen: Seen[] = [];
    const suggester = new ThreadSuggester(config("fit"), digest, { ask: answering([init, done("1\nNEAR 2,1,9")], seen) });
    expect(await suggester.suggest(LIST, "水やりの時間を朝に変えて")).toEqual({ status: "ok", best: "garden", near: ["ledger"] });
    expect(seen[0]!.prompt).toContain("<input>水やりの時間を朝に変えて</input>");
    expect(seen[0]!.prompt).toContain("持ち主: 庭の水やりを毎日18時にして");
    expect(seen[0]!.prompt).not.toContain("新しい会話");
    expect(seen[0]!.options).toMatchObject({ model: "sonnet", tools: [], persistSession: false, maxTurns: 1 });
  });

  test("合う会話が無いと答えたら、best を付けない", async () => {
    const suggester = new ThreadSuggester(config("none"), digest, { ask: answering([init, done("NONE\nNEAR -")]) });
    expect(await suggester.suggest(LIST, "明日の天気を教えて")).toEqual({ status: "ok", near: [] });
  });

  test("形の違う答えは、候補なしにする", () => {
    for (const answer of ["たぶん1番です", "1番", ""]) expect(verdictFrom(answer, candidates)).toBeUndefined();
    expect(verdictFrom("9\nNEAR -", candidates)).toEqual({ near: [] });
  });

  test("渡すのは新しい順の20件までで、古い会話は渡さない", async () => {
    const seen: Seen[] = [];
    const many = Array.from({ length: THREAD_LIMIT + 5 }, (_, index) => summary(`c${index}`, `題${index}`));
    const suggester = new ThreadSuggester(config("many"), async () => DIGESTS.garden, { ask: answering([init, done("NONE")], seen) });
    await suggester.suggest(many, "水やりの続き");
    expect(seen[0]!.prompt).toContain("題: 題19");
    expect(seen[0]!.prompt).not.toContain("題: 題20");
    expect(threadsFor(candidates)).toStartWith("<threads>\n## 1\n題: 庭の水やりの予定");
  });

  test("短い入力と、鍵の形の文字列がある入力では呼ばない", async () => {
    const seen: Seen[] = [];
    const suggester = new ThreadSuggester(config("skip"), digest, { ask: answering([init, done("1")], seen) });
    for (const text of ["水や", `ghp_${"a1B2".repeat(9)} を使って`]) expect(await suggester.suggest(LIST, text)).toEqual({ status: "unavailable" });
    expect(seen).toHaveLength(0);
  });

  test("利用上限は、戻る時刻まで呼び直さない", async () => {
    let now = 1_000_000;
    const seen: Seen[] = [];
    const limited = answering([init, { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 2000 } }, done("1")], seen);
    const suggester = new ThreadSuggester(config("limit"), digest, { ask: limited, now: () => now });
    for (let round = 0; round < 3; round++) expect(await suggester.suggest(LIST, "水やりの続き")).toEqual({ status: "unavailable" });
    expect(seen).toHaveLength(1);
    now = 2_000_001;
    await suggester.suggest(LIST, "水やりの続き");
    expect(seen).toHaveLength(2);
  });

  test("会話の返事で分かっている利用上限の間も呼ばない", async () => {
    const seen: Seen[] = [];
    const suggester = new ThreadSuggester(config("known"), digest, { ask: answering([init, done("1")], seen), now: () => 0, limit: () => ({ message: "x", resetsAt: 10 }) });
    expect(await suggester.suggest(LIST, "水やりの続き")).toEqual({ status: "unavailable" });
    expect(seen).toHaveLength(0);
  });

  test("取りやめた呼び出しは中断し、次の入力はすぐ呼べる", async () => {
    let calls = 0;
    let aborted = false;
    const hanging = (({ options }: Seen) => {
      calls++;
      return (async function* () {
        if (calls > 1) return yield* [init, done("1")] as SDKMessage[];
        await new Promise((_, reject) =>
          options.abortController.signal.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          }),
        );
      })();
    }) as unknown as typeof query;
    const suggester = new ThreadSuggester(config("abort"), digest, { ask: hanging });
    const controller = new AbortController();
    const first = suggester.suggest(LIST, "水やりの続き", controller.signal);
    while (calls === 0) await Bun.sleep(5);
    controller.abort();
    expect(await first).toEqual({ status: "unavailable" });
    expect(aborted).toBe(true);
    expect(await suggester.suggest(LIST, "水やりの続きを")).toMatchObject({ status: "ok", best: "garden" });
  });

  test("口は、text の無い要求を断り、会話が無ければ空の候補を返して、会話を増やさない", async () => {
    const settings = config("http");
    const app = new App(settings);
    const fetch = createFetch(app, join(root, "web"));
    const host = `127.0.0.1:${settings.port}`;
    const post = (body: object) => fetch(new Request(`http://${host}${SUGGEST_PATH}`, { method: "POST", headers: { host, origin: `http://${host}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
    expect((await post({})).status).toBe(400);
    expect(await (await post({ text: "水やりの続き" })).json()).toEqual({ status: "ok", near: [] });
    expect(app.conversations.list()).toEqual([]);
  });
});
