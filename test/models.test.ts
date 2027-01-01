import { expect, test } from "bun:test";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import { currentPolicy, sessionOptions, type TurnRequest, type TurnResult } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { EventLogs } from "../src/server/events.ts";
import { isProtected, modelChoiceFile } from "../src/server/guard.ts";
import { createFetch } from "../src/server/http.ts";
import { botDefaultsOf, ModelChoices } from "../src/server/models.ts";

const all = ["low", "medium", "high", "xhigh", "max"] as const;
const info = (value: string, resolvedModel: string, levels: ModelInfo["supportedEffortLevels"] = [...all]): ModelInfo => ({
  value,
  resolvedModel,
  displayName: value,
  description: "",
  ...(levels ? { supportsEffort: true, supportedEffortLevels: levels } : {}),
});
const CATALOG = [info("default", "claude-opus-x"), info("opus", "claude-opus-x"), info("sonnet", "claude-sonnet-x"), info("lite", "claude-lite-x", undefined), info("mid", "claude-mid-x", ["low", "medium"]), info("claude-old-1", "claude-old-1")];
CATALOG[3] = { value: "lite", resolvedModel: "claude-lite-x", displayName: "lite", description: "" };

function setup(overrides: Partial<Config> = {}) {
  const home = mkdtempSync(join(tmpdir(), "cos-models-test-"));
  return loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), model: "sonnet", effort: undefined, botModel: undefined, camHome: undefined, ...overrides });
}
const choicesOf = (config: Config) => new ModelChoices(config, async () => CATALOG);
const optionsOf = async (config: Config, bot: string) => {
  const policy = currentPolicy(config);
  const picked = await choicesOf(config).resolve(bot === "cos" ? undefined : botDefaultsOf(config, bot, policy.agents.find((agent) => agent.name === bot)));
  const chosen = picked && "refused" in picked ? undefined : picked;
  const { model, effort } = sessionOptions(config, "/bin/false", { bot, policy: currentPolicy(config), chosen });
  return { model, effort };
};

test("別名のモデルだけを、そのモデルが受け付ける effort と一緒に出す", async () => {
  const settings = await choicesOf(setup()).settings();
  expect(settings.models.map(({ value, efforts }) => [value, efforts.length])).toEqual([["opus", 5], ["sonnet", 5], ["lite", 0], ["mid", 2]]);
  expect(settings.fallback).toEqual({ label: "sonnet", efforts: [...all], effort: undefined });
  expect(settings.choice).toEqual({});
});

test("一覧に無いモデルと、そのモデルに無い effort は受け付けず、控えも変えない", async () => {
  const config = setup();
  const choices = choicesOf(config);
  for (const wanted of [{ model: "claude-old-1" }, { model: "default" }, { model: "gpt" }, { model: 1 }, { effort: "huge" }, { model: "lite", effort: "low" }, { model: "mid", effort: "max" }]) {
    expect(await choices.choose(wanted)).toEqual({ refused: "使えないモデルか effort" });
  }
  expect(existsSync(modelChoiceFile(config.home))).toBe(false);
});

test("何も選ばなければ、一覧を聞かずに環境変数の設定のまま動く", async () => {
  const config = setup({ model: "custom", effort: "high" });
  let asked = 0;
  const choices = new ModelChoices(config, async () => (asked++, CATALOG));
  expect(await choices.resolve()).toBeUndefined();
  expect(asked).toBe(0);
  expect(await optionsOf(config, "cos")).toEqual({ model: "custom", effort: "high" });
});

test("選んだ値は CoS の options にだけ渡り、bot は変わらない", async () => {
  const config = setup({ effort: "low" });
  const before = await optionsOf(config, "implementer");
  await choicesOf(config).choose({ model: "opus", effort: "max" });
  expect(await optionsOf(config, "cos")).toEqual({ model: "opus", effort: "max" });
  expect(await optionsOf(config, "implementer")).toEqual(before);
  expect(before).toEqual({ model: "sonnet", effort: "low" });
});

test("effort に対応しないモデルには、COS_EFFORT も渡さない", async () => {
  const config = setup({ effort: "high" });
  await choicesOf(config).choose({ model: "lite" });
  expect(await optionsOf(config, "cos")).toEqual({ model: "lite", effort: undefined });
  await choicesOf(config).choose({ model: "opus" });
  expect(await optionsOf(config, "cos")).toEqual({ model: "opus", effort: "high" });
});

test("控えを手で書き換えても、知らない値は渡さない。一覧を聞けないときも既定で動く", async () => {
  const config = setup();
  writeFileSync(modelChoiceFile(config.home), JSON.stringify({ model: "evil --flag", effort: "huge" }));
  expect(await optionsOf(config, "cos")).toEqual({ model: "sonnet", effort: undefined });
  writeFileSync(modelChoiceFile(config.home), "{");
  expect(await choicesOf(config).resolve()).toBeUndefined();
  writeFileSync(modelChoiceFile(config.home), JSON.stringify({ model: "opus" }));
  const broken = new ModelChoices(config, async () => {
    throw new Error("claude が無い");
  });
  expect(await broken.resolve()).toBeUndefined();
});

test("bot は控えを書き換えられない", () => {
  const config = setup();
  expect(isProtected(modelChoiceFile(config.home), config)).toBe(true);
});

test("途中で変えた値は次の返事から使い、bot の知らせ、resume、立て直しの後も同じになる", async () => {
  const config = setup();
  mkdirSync(config.space, { recursive: true });
  const seen: { model?: string; effort?: string; resume?: string; bot: string }[] = [];
  let during: (() => Promise<unknown>) | undefined;
  const turn = async (_config: Config, request: TurnRequest): Promise<TurnResult> => {
    seen.push({ bot: request.bot, resume: request.resume, ...request.chosen });
    request.onSession?.({ sessionId: request.resume ?? `s-${request.bot}`, agents: [] });
    await during?.();
    during = undefined;
    if (request.bot === "cos" && request.letters.some(({ text }) => text === "立てて")) {
      const tools = (request.desk!.instance as unknown as { _registeredTools: Record<string, { handler: (input: object, extra: object) => Promise<unknown> }> })._registeredTools;
      await tools.start_bot!.handler({ bot: "researcher", title: "調べる", prompt: "調べる" }, {});
    }
    return { status: "done", text: "", sessionId: `s-${request.bot}`, durationMs: 0, rounds: 1, made: [], unread: [] };
  };
  const link = async () => ({ state: "none" }) as const;
  const open = () => new ConversationManager(config, new EventLogs(), { turn, link, models: choicesOf(config) });

  const manager = open();
  const { id } = manager.create();
  const say = async (to: ConversationManager, text: string) => {
    to.send(id, text);
    await to.settled(id);
  };
  await say(manager, "1通目");
  during = () => choicesOf(config).choose({ model: "opus", effort: "high" });
  await say(manager, "返事の途中で変える");
  await say(manager, "次の返事");
  const restarted = open();
  await restarted.recover();
  await say(restarted, "立て直した後");
  // bot の知らせで始まる返事も同じ値。bot には渡らない。
  await say(restarted, "立てて");

  expect(seen).toEqual([
    { bot: "cos", resume: undefined },
    { bot: "cos", resume: "s-cos" },
    { bot: "cos", resume: "s-cos", model: "opus", effort: "high" },
    { bot: "cos", resume: "s-cos", model: "opus", effort: "high" },
    { bot: "cos", resume: "s-cos", model: "opus", effort: "high" },
    { bot: "researcher", resume: undefined },
    { bot: "cos", resume: "s-cos", model: "opus", effort: "high" },
  ]);
});

test("画面の API は選んだ値を返し、知らない値は 400 にする", async () => {
  const config = setup();
  const app = new App(config, async () => undefined);
  Object.assign(app, { models: choicesOf(config) });
  const fetch = createFetch(app, config.home);
  const call = (body?: unknown) =>
    fetch(
      new Request(`http://127.0.0.1:${config.port}/api/models`, {
        headers: { host: `127.0.0.1:${config.port}`, origin: config.allowedOrigins[0]!, "content-type": "application/json", "sec-fetch-site": "same-origin" },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      }),
    );
  expect((await call({ model: "nope" })).status).toBe(400);
  expect((await call(null)).status).toBe(400);
  expect((await call({ model: "mid", effort: "low" })).status).toBe(200);
  expect(((await (await call()).json()) as { choice: unknown }).choice).toEqual({ model: "mid", effort: "low" });
  expect(((await (await call({})).json()) as { choice: unknown }).choice).toEqual({});
  expect(existsSync(modelChoiceFile(config.home))).toBe(false);
});

// 持ち主の確かめ（lsof）は、後から来た要求の方が先に終わることがある。
function slowFirstCheck(later: (string | undefined)[] = []) {
  const config = setup();
  const first = Promise.withResolvers<undefined>();
  let checks = 0;
  const app = new App(config, async () => (checks++ === 0 ? first.promise : later[checks - 2]));
  const models = choicesOf(config);
  Object.assign(app, { models });
  const fetch = createFetch(app, config.home);
  const call = (body?: unknown) =>
    fetch(
      new Request(`http://127.0.0.1:${config.port}/api/models`, {
        headers: { host: `127.0.0.1:${config.port}`, origin: config.allowedOrigins[0]!, "content-type": "application/json", "sec-fetch-site": "same-origin" },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      }),
    );
  const choiceIn = async (response: Promise<Response>) => ((await (await response).json()) as { choice: unknown }).choice;
  return { call, choiceIn, models, release: () => first.resolve(undefined) };
}

test("続けて選んだ値は、持ち主の確かめが後の分から終わっても、選んだ順に残る", async () => {
  const { call, choiceIn, release } = slowFirstCheck();
  const older = call({ model: "mid" });
  const newer = call({ model: "opus", effort: "high" });
  await Bun.sleep(20);
  release();
  expect(await choiceIn(older)).toEqual({ model: "mid" });
  expect(await choiceIn(newer)).toEqual({ model: "opus", effort: "high" });
  expect(await choiceIn(call())).toEqual({ model: "opus", effort: "high" });
});

test("保存が終わる前に読み直しても、選んだ値が返る", async () => {
  const { call, choiceIn, release } = slowFirstCheck();
  const saving = call({ model: "opus", effort: "high" });
  const reading = choiceIn(call());
  await Bun.sleep(20);
  release();
  expect(await reading).toEqual({ model: "opus", effort: "high" });
  await saving;
});

test("間に断られた分は控えを変えず、後の保存も止めない", async () => {
  const { call, choiceIn, release } = slowFirstCheck(["bot からは変えられません"]);
  const older = call({ model: "mid" });
  await Bun.sleep(20);
  const refused = call({ model: "lite" });
  await Bun.sleep(20);
  const newer = call({ model: "opus" });
  await Bun.sleep(20);
  release();
  expect((await refused).status).toBe(403);
  await older;
  expect(await choiceIn(newer)).toEqual({ model: "opus" });
  expect(await choiceIn(call())).toEqual({ model: "opus" });
});

test("確かめが返らない保存は断り、後の保存と読み込みを止めない", async () => {
  const { call, choiceIn, models } = slowFirstCheck();
  models.checkTimeoutMs = 50;
  const stuck = call({ model: "mid" });
  const newer = call({ model: "opus" });
  const reading = choiceIn(call());
  expect((await stuck).status).toBe(403);
  expect(await choiceIn(newer)).toEqual({ model: "opus" });
  expect(await reading).toEqual({ model: "opus" });
});
