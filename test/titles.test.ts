import { afterAll, describe, expect, test } from "bun:test";
import type { query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnRequest, TurnResult } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { EventLogs } from "../src/server/events.ts";
import { askTitle, materialOf, MAX_TITLE_TRIES, titleFrom, type MakeTitle } from "../src/server/titles.ts";
import type { LogEvent, RunStatus } from "../src/shared/protocol.ts";

const root = mkdtempSync(join(tmpdir(), "cos-titles-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function configAt(name: string): Config {
  const home = join(root, name);
  return { ...loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), agentsRoot: join(import.meta.dir, "..") }), camHome: undefined, tracker: undefined, bashGuard: undefined };
}

// Claude Code は呼ばない。返事も題も偽物。
function serve(config: Config, title: MakeTitle, status: () => RunStatus = () => "done") {
  const turn = async (_config: Config, request: TurnRequest): Promise<TurnResult> => {
    request.onSession?.({ sessionId: "s-1", model: "claude-test", agents: ["cos"] });
    request.onEvent({ kind: "text", text: "返事" });
    return { sessionId: "s-1", status: status(), text: "返事", durationMs: 1, rounds: 1, turns: 1, made: [], unread: [] };
  };
  return new ConversationManager(config, new EventLogs(), { turn, title, link: async () => ({ state: "present", sessionId: "s-1", command: "" }) });
}

async function say(manager: ConversationManager, id: string, text: string) {
  expect(manager.send(id, text)).toMatchObject({ accepted: true });
  await manager.settled(id);
  await manager.named(id);
}

describe("会話の題", () => {
  test("挨拶では今の題のままで、中身が見えた時点で付き、その後は呼ばず、立て直しても残る", async () => {
    const config = configAt("later");
    const asked: string[] = [];
    const title: MakeTitle = async (material) => {
      asked.push(material);
      return material.includes("文字化け") ? "CSVの文字化けを直す" : undefined;
    };
    const manager = serve(config, title);
    const { id } = manager.create();
    await say(manager, id, "おはよう");
    expect(manager.get(id)!.title).toBe("おはよう");
    await say(manager, id, "CSV の取り込みで文字化けする");
    expect(manager.get(id)!.title).toBe("CSVの文字化けを直す");
    await say(manager, id, "ありがとう");
    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain("持ち主: おはよう\nCoS: 返事\n持ち主: CSV の取り込みで文字化けする");
    expect(serve(config, title).list()[0]!.title).toBe("CSVの文字化けを直す");
  });

  test("作れない会話は、上限の回数で呼ぶのをやめ、題は空にならない", async () => {
    let calls = 0;
    const manager = serve(configAt("tries"), async () => {
      calls++;
      throw new Error("失敗");
    });
    const { id } = manager.create();
    for (let nth = 0; nth < MAX_TITLE_TRIES + 2; nth++) await say(manager, id, `発言${nth}`);
    expect(calls).toBe(MAX_TITLE_TRIES);
    expect(manager.get(id)).toMatchObject({ title: "発言0", lastStatus: "done" });
  });

  test("題作りが終わらなくても、返事は終わり、次の文も受ける", async () => {
    const answer = Promise.withResolvers<string>();
    const manager = serve(configAt("slow"), () => answer.promise);
    const { id } = manager.create();
    for (const text of ["一", "二"]) {
      manager.send(id, text);
      await manager.settled(id);
    }
    expect(manager.get(id)).toMatchObject({ title: "一", lastStatus: "done", running: false });
    expect(manager.busy()).toBe(false);
    answer.resolve("後から届いた題");
    await manager.named(id);
    expect(manager.get(id)!.title).toBe("後から届いた題");
  });

  test("利用上限で止まった返事の後は、呼ばない", async () => {
    let calls = 0;
    const manager = serve(configAt("limit"), async () => `${++calls}`, () => "usage_limit");
    const { id } = manager.create();
    await say(manager, id, "一");
    expect(calls).toBe(0);
  });
});

test("渡す材料は、持ち主と CoS の文だけで、長さを抑える", () => {
  const event = (body: object) => ({ seq: 0, at: "", ...body }) as LogEvent;
  const events = [
    event({ kind: "user", text: "", messageId: "a" }),
    event({ kind: "text", text: "botの文", jobId: "b" }),
    ...Array.from({ length: 30 }, (_, i) => event({ kind: "text", text: `${i}:${"あ".repeat(1000)}` })),
  ];
  const { material, asks } = materialOf(events);
  expect(asks).toBe(1);
  expect(material).toContain("持ち主: （画像）");
  expect(material).toContain("（中略）");
  expect(material).not.toContain("botの文");
  expect(material.length).toBeLessThan(3500);
});

test.each([
  ["「CSVの文字化け修正」", "CSVの文字化け修正"],
  ["# 家計簿の取り込み。\n補足", "家計簿の取り込み"],
  ["NONE", undefined],
  ["none。", undefined],
  ["", undefined],
  ["あ".repeat(31), undefined],
])("答え %p から題を取る", (answer, expected) => {
  expect(titleFrom(answer)).toBe(expected);
});

describe("題を作る呼び出し", () => {
  const config = configAt("ask");
  const init = { type: "system", subtype: "init", session_id: "s", model: "m", agents: [], apiKeySource: "none", mcp_servers: [] };
  const done = { type: "result", subtype: "success", is_error: false, result: "題です", num_turns: 1 };
  const answering = (messages: object[], seen: unknown[] = []) =>
    (({ options }: { options: unknown }) => {
      seen.push(options);
      return (async function* () {
        yield* messages as SDKMessage[];
      })();
    }) as unknown as typeof query;

  test("道具も設定も持たせず、記録を残さない", async () => {
    const seen: unknown[] = [];
    expect(await askTitle(config, "材料", { ask: answering([init, done], seen) })).toBe("題です");
    expect(seen[0]).toMatchObject({ tools: [], mcpServers: {}, strictMcpConfig: true, settingSources: [], persistSession: false, maxTurns: 1, permissionMode: "dontAsk", model: "haiku" });
  });

  test.each([
    ["利用上限", [init, { type: "rate_limit_event", rate_limit_info: { status: "rejected" } }, done]],
    ["API 鍵での起動", [{ ...init, apiKeySource: "user" }, done]],
    ["答えが無い", [init]],
  ])("%s は失敗にする", async (_name, messages) => {
    await expect(askTitle(config, "材料", { ask: answering(messages) })).rejects.toThrow();
  });
});
