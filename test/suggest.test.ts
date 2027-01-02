import { afterAll, describe, expect, test } from "bun:test";
import type { Options, query, SDKMessage, startup } from "@anthropic-ai/claude-agent-sdk";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { floorOf } from "../src/server/floor.ts";
import { createFetch } from "../src/server/http.ts";
import type { Candidate, Digest } from "../src/server/search.ts";
import { threadsFor, ThreadSuggester, verdictFrom } from "../src/server/suggest.ts";
import { STANDBY_PATH, SUGGEST_PATH, THREAD_LIMIT } from "../src/shared/launcher.ts";
import type { ConversationSummary } from "../src/shared/protocol.ts";
import { SuggestFlow } from "../src/web/launcher/useSuggest.ts";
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

type Warm = { options: Options; prompts: string[]; closed: boolean };
function warming(warms: Warm[], ready: Promise<void> = Promise.resolve(), messages: object[] = [init, done("1\nNEAR -")]) {
  return (async ({ options }: { options: Options }) => {
    const warm: Warm = { options, prompts: [], closed: false };
    warms.push(warm);
    await ready;
    return {
      query: (prompt: string) => {
        warm.prompts.push(prompt);
        return (async function* () {
          yield* messages as SDKMessage[];
        })();
      },
      close: () => {
        warm.closed = true;
      },
    };
  }) as unknown as typeof startup;
}
const settled = () => Bun.sleep(20);
const text = "水やりの時間を朝に変えて";

describe("判定の claude を先に起こす", () => {
  test("起こすのは1本だけで、次の判定はそれに文を書き、起こし直さない", async () => {
    const warms: Warm[] = [];
    const cold: Seen[] = [];
    const suggester = new ThreadSuggester(config("warm"), digest, { start: warming(warms), ask: answering([init, done("NONE\nNEAR -")], cold) });
    suggester.prepare(LIST);
    suggester.prepare(LIST);
    await settled();
    expect(warms).toHaveLength(1);
    expect(warms[0]!.prompts).toEqual([]);
    expect(warms[0]!.options).toMatchObject({ model: "sonnet", tools: [], persistSession: false, maxTurns: 1 });
    expect(await suggester.suggest(LIST, text)).toEqual({ status: "ok", best: "garden", near: [] });
    expect(warms[0]!.prompts).toHaveLength(1);
    expect(warms[0]!.prompts[0]).toContain(`<input>${text}</input>`);
    expect(cold).toHaveLength(0);
    await suggester.suggest(LIST, text);
    expect(cold).toHaveLength(1);
  });

  test("使わずに閉じる合図と寿命で、閉じる", async () => {
    const warms: Warm[] = [];
    const suggester = new ThreadSuggester(config("release"), digest, { start: warming(warms), lifeMs: 60 });
    suggester.prepare(LIST);
    await settled();
    suggester.release();
    await settled();
    expect(warms[0]).toMatchObject({ closed: true, prompts: [] });
    expect(warms[0]!.options.abortController!.signal.aborted).toBe(true);
    suggester.prepare(LIST);
    await Bun.sleep(150);
    expect(warms[1]).toMatchObject({ closed: true, prompts: [] });
  });

  test("起こし終わる前に中断した判定は、起こした分を使わずに残す", async () => {
    const warms: Warm[] = [];
    const gate = Promise.withResolvers<void>();
    const suggester = new ThreadSuggester(config("wait"), digest, { start: warming(warms, gate.promise) });
    suggester.prepare(LIST);
    const abort = new AbortController();
    const first = suggester.suggest(LIST, text, abort.signal);
    await settled();
    abort.abort();
    expect(await first).toEqual({ status: "unavailable" });
    gate.resolve();
    expect(await suggester.suggest(LIST, text)).toEqual({ status: "ok", best: "garden", near: [] });
    expect(warms).toHaveLength(1);
    expect(warms[0]!.prompts).toHaveLength(1);
  });

  test("起こせなかったときは、ふつうに呼ぶ", async () => {
    const cold: Seen[] = [];
    const failing = (async () => {
      throw new Error("起こせない");
    }) as unknown as typeof startup;
    const suggester = new ThreadSuggester(config("failed"), digest, { start: failing, ask: answering([init, done("1\nNEAR -")], cold) });
    suggester.prepare(LIST);
    expect(await suggester.suggest(LIST, text)).toEqual({ status: "ok", best: "garden", near: [] });
    expect(cold).toHaveLength(1);
  });

  test("待っている間に終わった claude は使わない", async () => {
    const warms: Warm[] = [];
    const cold: Seen[] = [];
    const suggester = new ThreadSuggester(config("died"), digest, { start: warming(warms), ask: answering([init, done("1\nNEAR -")], cold) });
    suggester.prepare(LIST);
    await settled();
    const child = warms[0]!.options.spawnClaudeCodeProcess!({ command: "true", args: [], env: {}, signal: new AbortController().signal });
    await new Promise((resolve) => child.once("exit", resolve));
    await settled();
    expect(warms[0]!.closed).toBe(true);
    await suggester.suggest(LIST, text);
    expect(cold).toHaveLength(1);
    expect(warms[0]!.prompts).toEqual([]);
  });

  test("利用上限、利用上限の後、止めている間、会話が無いときは起こさない", async () => {
    const warms: Warm[] = [];
    const limited = new ThreadSuggester(config("limit-reply"), digest, { start: warming(warms), limit: () => ({ resetsAt: Date.now() / 1000 + 60, message: "上限" }) });
    limited.prepare(LIST);
    const held = config("gate");
    floorOf(held).gate.holding = true;
    new ThreadSuggester(held, digest, { start: warming(warms) }).prepare(LIST);
    new ThreadSuggester(config("empty-list"), digest, { start: warming(warms) }).prepare([]);
    const spent = new ThreadSuggester(config("spent"), digest, { start: warming(warms), ask: answering([init, { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Math.round(Date.now() / 1000) + 600 } }, done("1")]) });
    expect(await spent.suggest(LIST, text)).toEqual({ status: "unavailable" });
    spent.prepare(LIST);
    await settled();
    expect(warms).toHaveLength(0);
  });

  test("アカウントを選んでいる間に後回しになったら、起こさない", async () => {
    const warms: Warm[] = [];
    const settings = config("gate-during");
    const suggester = new ThreadSuggester(settings, digest, { start: warming(warms) });
    suggester.prepare(LIST);
    floorOf(settings).gate.holding = true;
    await settled();
    expect(warms).toHaveLength(0);
  });

  test("合図の口は、文を受け取らずに起こして閉じる", async () => {
    const settings = config("route");
    const app = new App(settings);
    const calls: boolean[] = [];
    app.standby = (on) => void calls.push(on);
    const answer = createFetch(app, join(root, "route", "web"));
    const post = (body: unknown) => answer(new Request(`http://127.0.0.1:4517${STANDBY_PATH}`, { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1:4517", origin: "http://127.0.0.1:4517" }, body: JSON.stringify(body) }));
    expect((await post({ on: true })).status).toBe(200);
    expect((await post({ on: false })).status).toBe(200);
    expect((await post({})).status).toBe(400);
    expect(calls).toEqual([true, false]);
  });
});

const until = async (ready: () => boolean) => {
  while (!ready()) await Bun.sleep(5);
};

// 画面の打ち方と、サーバーの待たせた1本をつなぐ。
function typing(name: string) {
  const warms: Warm[] = [];
  const cold: Seen[] = [];
  const gate = Promise.withResolvers<void>();
  const answers: Promise<unknown>[] = [];
  const suggester = new ThreadSuggester(config(name), digest, { start: warming(warms, gate.promise), ask: answering([init, done("1\nNEAR -")], cold) });
  const flow = new SuggestFlow({
    suggest: (input, signal) => {
      const answer = suggester.suggest(LIST, input, signal);
      answers.push(answer);
      return answer;
    },
    standby: async (on) => (on ? suggester.prepare(LIST) : suggester.release()),
    change: () => {},
  });
  return { warms, cold, gate, answers, flow };
}
const question = "水やりの時間を朝に変えて。";
const secret = `${question}ghp_${"a1B2".repeat(9)}`;

function closedUnused(warms: Warm[]) {
  expect(warms).toHaveLength(1);
  expect({ closed: warms[0]!.closed, prompts: warms[0]!.prompts.length, aborted: warms[0]!.options.abortController!.signal.aborted }).toEqual({ closed: true, prompts: 0, aborted: true });
}

describe("判定に使われなかった1本", () => {
  for (const [name, hide] of [["起こし終わる前に、空にして隠す", true], ["起こし終わる前に、入力が空になる", false]] as const) {
    test(`${name}と、閉じる`, async () => {
      const { warms, cold, gate, answers, flow } = typing(`unused-asking-${hide}`);
      flow.update(question, false);
      await until(() => answers.length === 1 && warms.length === 1);
      flow.update("", false);
      if (hide) flow.release();
      expect(warms[0]!.options.abortController!.signal.aborted).toBe(true);
      gate.resolve();
      await settled();
      closedUnused(warms);
      expect(cold).toHaveLength(0);
    });
  }

  for (const [name, leave] of [
    ["空にして隠す", (flow: SuggestFlow) => (flow.update("", false), flow.release())],
    ["文を残したまま隠す", (flow: SuggestFlow) => flow.release()],
  ] as const) {
    test(`鍵の形の文字列を打ち足して${name}と、閉じる`, async () => {
      const { warms, cold, gate, answers, flow } = typing(`unused-secret-${name}`);
      gate.resolve();
      flow.update("水やりの時間", false);
      await until(() => warms.length === 1);
      flow.update(secret, false);
      await until(() => answers.length === 1);
      expect(await answers[0]).toEqual({ status: "unavailable" });
      leave(flow);
      await settled();
      closedUnused(warms);
      expect(cold).toHaveLength(0);
    });
  }

  test("起こし終わる前に文を残して隠すと、その判定が待たせた分を使い、起こし直さない", async () => {
    const { warms, cold, gate, answers, flow } = typing("unused-hide-asking");
    flow.update(question, false);
    await until(() => answers.length === 1 && warms.length === 1);
    await settled();
    flow.release();
    gate.resolve();
    expect(await answers[0]).toEqual({ status: "ok", best: "garden", near: [] });
    expect(warms).toHaveLength(1);
    expect(warms[0]!.prompts).toHaveLength(1);
    expect(cold).toHaveLength(0);
  });
});
