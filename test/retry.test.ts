import { afterAll, describe, expect, spyOn, test } from "bun:test";
import type { query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import { currentPolicy, runTurn, type TurnRequest, type TurnResult } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { RETRY_TEXT } from "../src/server/crewtext.ts";
import { EventLogs } from "../src/server/events.ts";
import { createFetch } from "../src/server/http.ts";
import { keptOf } from "../src/server/kept.ts";
import { letter, type Letter } from "../src/server/mail.ts";
import { NOTICE_HEAD } from "../src/server/notice.ts";
import { retryableOf } from "../src/server/retry.ts";
import { retryPath, TERMINAL, type LogEvent, type PersistedBody } from "../src/shared/protocol.ts";
import { retryTargetOf } from "../src/web/model/queries.ts";
import { convertItem } from "../src/web/model/thread.ts";
import { applyEvents, EMPTY_TIMELINE } from "../src/web/model/timeline.ts";
import { ROOT } from "./support.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const configAt = (): Config => {
  const root = mkdtempSync(join(tmpdir(), "cos-again-"));
  roots.push(root);
  return { ...loadConfig({ home: root, space: join(root, "space"), settingsFile: join(root, "config.json"), agentsRoot: ROOT }), camHome: undefined, tracker: undefined, bashGuard: undefined };
};

type Step = "read" | "unread" | "done" | "hang";
type Asked = { letters: Letter[]; resume?: string; byOwner: boolean };

// read は依頼を読んでから、unread は読む前にエラーで終わる。hang は止められるまで終わらない。
function world(config: Config, steps: Step[]) {
  const asked: Asked[] = [];
  const turn = async (_config: Config, request: TurnRequest): Promise<TurnResult> => {
    asked.push({ letters: request.letters, resume: request.resume, byOwner: request.byOwner?.() === true });
    const step = steps.shift() ?? "done";
    const ended = { text: "", durationMs: 1, rounds: 1, made: [] };
    if (step === "unread") return { status: "error", detail: "届かない", unread: request.letters, ...ended };
    request.onSession?.({ sessionId: "s-1", agents: [] });
    if (step === "hang") {
      if (!request.signal.aborted) await new Promise((resolve) => request.signal.addEventListener("abort", resolve, { once: true }));
      return { status: "aborted", detail: "止められました", sessionId: "s-1", unread: request.letters, ...ended };
    }
    return { status: step === "done" ? "done" : "error", detail: step === "done" ? undefined : "API Error (ENOTFOUND)", sessionId: "s-1", unread: [], ...ended };
  };
  const manager = new ConversationManager(config, new EventLogs(), { turn, link: async () => ({ state: "none" }) });
  return { manager, asked };
}

const targetOf = (manager: ConversationManager, id: string) => retryableOf(manager.log(id).read());
const kinds = (manager: ConversationManager, id: string) => manager.log(id).read().map(({ kind }) => kind);
const png = { mediaType: "image/png", data: "iVBORw0KGgo=" };
const file = { name: "a.txt", data: Buffer.from("中身").toString("base64") };

async function failed(steps: Step[]) {
  const config = configAt();
  const made = world(config, steps);
  const { id } = made.manager.create();
  made.manager.send(id, "頼む", "m1", [png], [file]);
  await made.manager.settled(id);
  return { config, id, ...made };
}

describe("やり直し", () => {
  test("依頼を読んだ後のエラーは、同じ会話の続きに知らせだけを渡し、持ち主の文を送り直さない", async () => {
    const { manager, asked, id } = await failed(["read"]);
    expect(await manager.retry(id, targetOf(manager, id)!.seq)).toEqual({ retried: true });
    await manager.settled(id);
    expect(asked[1]).toMatchObject({ resume: "s-1", byOwner: true });
    expect(asked[1]!.letters.map(({ text, owner }) => [text, owner])).toEqual([[RETRY_TEXT, undefined]]);
    expect(kinds(manager, id).filter((kind) => kind === "user")).toHaveLength(1);
    expect(manager.log(id).read().filter((event) => event.kind === "notices")).toMatchObject([{ jobIds: [], retry: true }]);
    expect(targetOf(manager, id)).toBeUndefined();
  });

  test("読まれる前のエラーは、元の文と画像とファイルをそのまま渡し直す", async () => {
    const { manager, asked, id } = await failed(["unread"]);
    await manager.retry(id, targetOf(manager, id)!.seq);
    await manager.settled(id);
    expect(asked[1]!.letters.map(({ text, images, files }) => [text, images?.length, files?.[0]?.name])).toEqual([["頼む", 1, "a.txt"]]);
    expect(asked[1]!.byOwner).toBe(true);
  });

  test("続けて2回頼んでも、返事は1回だけ始まる", async () => {
    const { manager, asked, id } = await failed(["read"]);
    const { seq } = targetOf(manager, id)!;
    const answers = await Promise.all([manager.retry(id, seq), manager.retry(id, seq)]);
    await manager.settled(id);
    expect(answers.filter((answer) => "retried" in answer)).toHaveLength(1);
    expect(asked).toHaveLength(2);
    expect(await manager.retry(id, seq)).toHaveProperty("reason");
    expect(asked).toHaveLength(2);
  });

  test("また失敗したら、新しい番号でもう一度やり直せる。何も読まずに終わった分を挟んでも、知らせは落ちない", async () => {
    const { manager, asked, id } = await failed(["read", "unread", "done"]);
    const first = targetOf(manager, id)!;
    await manager.retry(id, first.seq);
    await manager.settled(id);
    const second = targetOf(manager, id)!;
    expect(second.seq).toBeGreaterThan(first.seq);
    expect(second).toMatchObject({ byOwner: true, read: true });
    await manager.retry(id, second.seq);
    await manager.settled(id);
    expect(asked[2]!.letters.map(({ text }) => text)).toEqual([RETRY_TEXT, RETRY_TEXT]);
    expect(targetOf(manager, id)).toBeUndefined();
  });

  test("後に会話が進んだ返事は、やり直さない", async () => {
    const { manager, asked, id } = await failed(["read", "done"]);
    const { seq } = targetOf(manager, id)!;
    manager.send(id, "次", "m2");
    await manager.settled(id);
    expect(await manager.retry(id, seq)).toHaveProperty("reason");
    expect(asked).toHaveLength(2);
  });

  test("サーバーを立て直した後も、残った文と持ち主の権限を引き継いでやり直せる", async () => {
    const { config, id } = await failed(["unread"]);
    const { manager, asked } = world(config, ["done"]);
    await manager.open(id);
    await manager.retry(id, targetOf(manager, id)!.seq);
    await manager.settled(id);
    expect(asked[0]!.letters.map(({ text, files }) => [text, files?.length])).toEqual([["頼む", 1]]);
    expect(asked[0]!.byOwner).toBe(true);
  });

  test("やり直しを持ち主が止めたら、渡し直した依頼は次の返事に持ち越さない", async () => {
    const { manager, asked, id } = await failed(["unread", "hang", "done"]);
    await manager.retry(id, targetOf(manager, id)!.seq);
    manager.stop(id, "reply");
    await manager.settled(id);
    manager.send(id, "次", "m2");
    await manager.settled(id);
    expect(asked[2]!.letters.map(({ text }) => text)).toEqual(["次"]);
  });

  test("知らせで始まった返事のやり直しを止めても、bot の知らせは次の返事に残る", async () => {
    const { manager, asked } = world(configAt(), ["hang", "done"]);
    const { id } = manager.create();
    const report = `${NOTICE_HEAD}bot が終わった`;
    append(manager, id, { kind: "notices", jobIds: ["j"] }, { ...error, carried: [{ text: report }] });
    await manager.open(id);
    await manager.retry(id, targetOf(manager, id)!.seq);
    manager.stop(id, "reply");
    await manager.settled(id);
    manager.send(id, "次", "m1");
    await manager.settled(id);
    expect(asked[1]!.letters.map(({ text }) => text)).toEqual([report, "次"]);
  });

  test("控えを作り直すための覚えにも、やり直しの権限が残る", async () => {
    const { manager, id } = await failed(["read"]);
    expect(keptOf(manager.log(id).read()).runs.at(-1)?.retry).toEqual({ byOwner: true, read: true });
  });

  const append = (manager: ConversationManager, id: string, ...bodies: PersistedBody[]) => {
    for (const body of bodies) manager.log(id).append(body);
  };
  const error = { kind: "run_finished", status: "error", detail: "x", durationMs: 0 } as const;
  const started: PersistedBody = { kind: "run_started", profile: "p", sessionId: "s-1", agents: [] };

  test.each<[string, PersistedBody]>([
    ["retry の覚えがある記録", { ...error, retry: { byOwner: false, read: true } }],
    ["覚えの無い古い記録", error],
  ])("bot の知らせで始まった返事（%s）は、持ち主の権限を持たずにやり直す", async (_name, ending) => {
    const { manager, asked } = world(configAt(), ["done"]);
    const { id } = manager.create();
    append(manager, id, { kind: "notices", jobIds: ["j"] }, started, ending);
    await manager.retry(id, targetOf(manager, id)!.seq);
    await manager.settled(id);
    expect(asked[0]).toMatchObject({ byOwner: false });
    expect(asked[0]!.letters.map(({ text }) => text)).toEqual([RETRY_TEXT]);
  });

  test("ほかのプロバイダーで途中まで動いた返事は、別のプロバイダーではやり直さない", async () => {
    const { manager, asked } = world(configAt(), []);
    const { id } = manager.create();
    append(manager, id, { kind: "user", text: "頼む" }, { kind: "run_started", profile: "codex", agents: [] }, error);
    expect(await manager.retry(id, targetOf(manager, id)!.seq)).toMatchObject({ reason: expect.stringContaining("codex") });
    expect(asked).toHaveLength(0);
  });
});

describe("やり直せる返事", () => {
  const log = (...bodies: PersistedBody[]) => bodies.map((body, index) => ({ ...body, seq: index + 1, at: new Date(index).toISOString() }) as LogEvent);
  const asked: PersistedBody = { kind: "user", text: "頼む", messageId: "m1" };
  const ran: PersistedBody = { kind: "run_started", profile: "p", sessionId: "s", agents: [] };
  const error: PersistedBody = { kind: "run_finished", status: "error", durationMs: 0 };
  const noted: PersistedBody = { kind: "run_finished", status: "error", durationMs: 0, notice: { of: "other" } };

  test("エラーの返事と、その後のサーバーの知らせは、やり直せる返事を変えない", () => {
    expect(retryableOf(log(asked, ran, error, noted))).toMatchObject({ seq: 3, byOwner: true, read: true });
  });

  test.each<[string, PersistedBody[]]>([
    ["正常な終わり", [asked, ran, { kind: "run_finished", status: "done", durationMs: 0 }]],
    ["止めた返事", [asked, ran, { kind: "run_finished", status: "aborted", durationMs: 0 }]],
    ["利用上限", [asked, ran, { kind: "run_finished", status: "usage_limit", durationMs: 0 }]],
    ["ターミナルで続けた分", [asked, { ...ran, profile: TERMINAL }, error]],
    ["次の返事が始まっている", [asked, ran, error, { kind: "notices", jobIds: [] }]],
    ["サーバーの知らせだけ", [noted]],
  ])("%s は、やり直せない", (_name, bodies) => {
    expect(retryableOf(log(...bodies))).toBeUndefined();
  });

  test("画面は、いちばん後のエラーの返事だけを指し、やり直しを始めたら指さない", () => {
    const shown = (...bodies: PersistedBody[]) => retryTargetOf(applyEvents(EMPTY_TIMELINE, log(...bodies)).items);
    expect(shown(asked, ran, error)?.retrySeq).toBe(3);
    expect(shown(asked, ran, error, noted)?.retrySeq).toBe(3);
    expect(shown(noted)).toBeUndefined();
    expect(shown(asked, ran, error, { kind: "notices", jobIds: [], retry: true })).toBeUndefined();
    expect(shown(asked, ran, error, { kind: "user", text: "次" })).toBeUndefined();
    const again = applyEvents(EMPTY_TIMELINE, log(asked, ran, error, { kind: "notices", jobIds: [], retry: true })).items.at(-1)!;
    expect(again).toMatchObject({ kind: "run", retried: true, status: "running" });
    expect(convertItem(again).status).toEqual({ type: "running" });
  });
});

test("API に届かないままやり直しを諦めた返事は、依頼が読まれた扱いになる", async () => {
  const log = spyOn(console, "warn").mockImplementation(() => {});
  const config = configAt();
  const ask = (async function* () {
    yield { type: "system", subtype: "init", session_id: "s-1", model: "m", agents: [], apiKeySource: "none", mcp_servers: [] };
    yield { type: "system", subtype: "api_retry", attempt: 15, max_retries: 15, retry_delay_ms: 1, error_status: null, error: "unknown" };
    yield { type: "assistant", error: "server_error", parent_tool_use_id: null, message: { id: "synthetic", content: [{ type: "text", text: "API Error: Can't reach the API server (ENOTFOUND)" }] } };
    yield { type: "result", subtype: "success", is_error: true, result: "API Error (ENOTFOUND)", api_error_status: null, terminal_reason: "api_error", stop_reason: "stop_sequence", num_turns: 1 };
  }) as unknown as () => AsyncGenerator<SDKMessage>;
  const turn = await runTurn(config, { bot: "cos", policy: currentPolicy(config), letters: [letter("頼む")], signal: new AbortController().signal, onEvent: () => {} }, { ask: ask as unknown as typeof query, graceMs: 20 });
  expect(turn).toMatchObject({ status: "error", sessionId: "s-1", unread: [] });
  log.mockRestore();
});

test("API は、番号が無ければ 400、やり直せなければ理由と 409 を返す", async () => {
  const config = configAt();
  const app = new App(config);
  const serve = createFetch(app, join(config.home, "web"));
  const { id } = app.conversations.create();
  const post = (body: unknown) => serve(new Request(`http://127.0.0.1:${config.port}${retryPath(id)}`, { method: "POST", headers: { "content-type": "application/json", host: `127.0.0.1:${config.port}`, origin: `http://127.0.0.1:${config.port}` }, body: JSON.stringify(body) }));
  expect((await post({})).status).toBe(400);
  const refused = await post({ seq: 1 });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toHaveProperty("error");
});
