import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import { currentPolicy, sessionOptions, type TurnRequest, type TurnResult } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { EventLogs } from "../src/server/events.ts";
import { modelChoiceFile } from "../src/server/guard.ts";
import { createFetch } from "../src/server/http.ts";
import { botDefaultsOf, ModelChoices } from "../src/server/models.ts";
import type { BotModelSettings, ModelSettings } from "../src/shared/protocol.ts";
import { ROOT, type HookOutput } from "./support.ts";

const home = mkdtempSync(join(tmpdir(), "cos-provider-choice-"));
const config: Config = { ...loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), agentsRoot: ROOT }), camHome: undefined, tracker: undefined, bashGuard: undefined };
mkdirSync(config.space, { recursive: true });
writeFileSync(modelChoiceFile(home), "{}");

async function denied(bot: string, tool_name: string, tool_input: object) {
  const options = sessionOptions(config, "/bin/false", { bot, id: "b-1", policy: currentPolicy(config) });
  const gone = AbortSignal.timeout(20);
  for (const { matcher, hooks } of options.hooks!.PreToolUse!) {
    if (matcher !== undefined && !new RegExp(`^(${matcher})$`).test(tool_name)) continue;
    for (const hook of hooks) {
      const output = (await hook({ hook_event_name: "PreToolUse", cwd: config.space, agent_type: bot, tool_name, tool_input } as never, "t", { signal: gone })) as HookOutput;
      if (output.hookSpecificOutput) return output.hookSpecificOutput.permissionDecision === "deny";
    }
  }
  return false;
}

const file = modelChoiceFile(home);

test.each([
  ["Write", { file_path: file, content: "{}" }],
  ["Edit", { file_path: file, old_string: "{}", new_string: '{"provider":"codex"}' }],
  ["Bash", { command: `echo '{"model":"opus"}' > ${file}` }],
  ["Bash", { command: `rm ${file}` }],
] as const)("柵の無い bot は、選んだプロバイダーとモデルの控えを書き換えられない: %s %o", async (tool, input) => {
  expect(await denied("implementer", tool, input)).toBe(true);
});

const levels = ["low", "high", "max"] as const;
const info = (value: string): ModelInfo => ({ value, resolvedModel: `claude-${value}-x`, displayName: value, description: "", supportsEffort: true, supportedEffortLevels: [...levels] });
const CATALOG = [info("opus"), info("sonnet"), info("haiku")];
const NOT_RUNNABLE = ["agy", "grok"];

const definition = (name: string, extra = "") => `---\nname: ${name}\ndescription: ${name} の仕事をする。\n${extra}---\n\n## 役割\n\n試験用。\n`;

function place(overrides: Partial<Config> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cos-provider-choice-"));
  const agentsRoot = join(dir, "repo");
  mkdirSync(join(agentsRoot, ".claude", "agents"), { recursive: true });
  cpSync(join(ROOT, ".claude", "agents", "cos.md"), join(agentsRoot, ".claude", "agents", "cos.md"));
  writeFileSync(join(agentsRoot, ".claude", "agents", "plain.md"), definition("plain"));
  writeFileSync(join(agentsRoot, ".claude", "agents", "pinned.md"), definition("pinned", "model: haiku\neffort: low\n"));
  return loadConfig({ home: dir, space: join(dir, "space"), settingsFile: join(dir, "config.json"), agentsRoot, agentsDir: join(agentsRoot, ".claude", "agents"), camHome: undefined, model: "sonnet", effort: undefined, botModel: undefined, tracker: undefined, bashGuard: undefined, ...overrides });
}
const choicesOf = (at: Config) => new ModelChoices(at, async () => CATALOG);
const defaultsOf = (at: Config, name: string) => botDefaultsOf(at, name, currentPolicy(at).agents.find((agent) => agent.name === name));
const stored = (at: Config) => (existsSync(modelChoiceFile(at.home)) ? (JSON.parse(readFileSync(modelChoiceFile(at.home), "utf8")) as unknown) : undefined);

function api(at: Config, caller: () => Promise<string | undefined> = async () => undefined) {
  const app = new App(at, caller);
  Object.assign(app, { models: choicesOf(at) });
  const fetch = createFetch(app, at.home);
  return async (path: string, body?: unknown, site: string | null = "same-origin") => {
    const host = `127.0.0.1:${at.port}`;
    const headers = { host, origin: `http://${host}`, "content-type": "application/json", ...(site && { "sec-fetch-site": site }) };
    const response = await fetch(new Request(`http://${host}${path}`, { headers, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) }));
    return { status: response.status, body: (await response.json()) as ModelSettings & BotModelSettings & { error?: string } };
  };
}

test("一覧は4つで、実行する部分の無いものは理由を付けて選べないと返し、codex はコマンドが無いことを返す", async () => {
  const call = api(place());
  for (const path of ["/api/models", "/api/models/bots"]) {
    const { providers } = (await call(path)).body;
    expect(providers.map(({ id, available }) => [id, available])).toEqual([["cam", true], ["codex", true], ["agy", false], ["grok", false]]);
    for (const provider of providers.slice(2)) expect(provider.reason).toBeString();
    expect(providers[1]!.trouble?.kind).toBe("missing");
    expect(providers[0]!.models.map(({ value }) => value)).toEqual(["opus", "sonnet", "haiku"]);
  }
});

test.each([...NOT_RUNNABLE, "gemini", 1])("選べないプロバイダーは、サーバーの口でも断る: %s", async (provider) => {
  const at = place();
  const call = api(at);
  for (const path of ["/api/models", "/api/models/bots/plain"]) {
    const response = await call(path, { provider });
    expect(response.status).toBe(400);
    expect(response.body.error).toContain("プロバイダー");
  }
  expect(stored(at)).toBeUndefined();
});

test("bot の curl の形や、画面の操作でない呼び出し元からは、CoS の分も bot の分も変えられない", async () => {
  const at = place();
  const forged = api(at);
  const refusedCaller = api(at, async () => "CoS が起動しているプロセス（bot など）からは操作できません");
  for (const path of ["/api/models", "/api/models/bots/plain"]) {
    expect((await forged(path, { model: "opus" }, null)).status).toBe(403);
    expect((await refusedCaller(path, { model: "opus" })).status).toBe(403);
  }
  expect(stored(at)).toBeUndefined();
});

test("bot の分と CoS の分は、互いを消さない。入口の CoS と無い bot は、bot の口では受けない", async () => {
  const at = place();
  const call = api(at);
  expect((await call("/api/models/bots/cos", { model: "opus" })).status).toBe(404);
  expect((await call("/api/models/bots/__proto__", { model: "opus" })).status).toBe(404);
  expect((await call("/api/models", { provider: "cam", model: "opus" })).status).toBe(200);
  expect((await call("/api/models/bots/plain", { model: "haiku", effort: "max" })).status).toBe(200);
  expect(stored(at)).toEqual({ model: "opus", bots: { plain: { model: "haiku", effort: "max" } } });
  expect((await call("/api/models", {})).status).toBe(200);
  expect(stored(at)).toEqual({ bots: { plain: { model: "haiku", effort: "max" } } });
  expect((await call("/api/models/bots/plain", {})).status).toBe(200);
  expect(stored(at)).toBeUndefined();
});

test("bot の画面の選択は、定義の model と COS_BOT_MODEL より優先する。選ばなければ今と同じ", async () => {
  const at = place({ botModel: "sonnet", effort: "high" });
  const optionsOf = async (name: string) => {
    const picked = await choicesOf(at).resolve(defaultsOf(at, name));
    if (picked && "refused" in picked) throw new Error(picked.refused);
    const { model, effort } = sessionOptions(at, undefined, { bot: name, policy: currentPolicy(at), chosen: picked });
    return { model, effort };
  };
  expect(await optionsOf("pinned")).toEqual({ model: "sonnet", effort: "high" });
  await choicesOf(at).choose({ model: "opus" }, defaultsOf(at, "pinned"));
  expect(await optionsOf("pinned")).toEqual({ model: "opus", effort: "high" });
  expect(await optionsOf("plain")).toEqual({ model: "sonnet", effort: "high" });
  await choicesOf(at).choose({ effort: "max" }, defaultsOf(at, "plain"));
  expect(await optionsOf("plain")).toEqual({ model: "sonnet", effort: "max" });
});

test("定義に effort がある bot は、画面で effort を選べない", async () => {
  const at = place();
  const call = api(at);
  expect((await call("/api/models/bots/pinned", { effort: "max" })).status).toBe(400);
  const pinned = (await call("/api/models/bots")).body.bots.find(({ name }) => name === "pinned")!;
  expect(pinned.fallback).toEqual({ label: "haiku", efforts: [], effort: "low" });
  expect(pinned.effortNote).toBeString();
});

type Seen = { bot: string; model?: string };
type Tools = Record<string, { handler: (input: object, extra: object) => Promise<unknown> }>;

function conversation(at: Config, during: (request: TurnRequest, seen: Seen[]) => Promise<Partial<TurnResult> | void> = async () => {}) {
  const seen: Seen[] = [];
  const turn = async (_config: Config, request: TurnRequest): Promise<TurnResult> => {
    seen.push({ bot: request.bot, ...request.chosen });
    request.onSession?.({ sessionId: `s-${request.bot}`, agents: [] });
    if (request.bot === "cos" && request.letters.some(({ text }) => text === "立てて")) {
      await (request.desk!.instance as unknown as { _registeredTools: Tools })._registeredTools.start_bot!.handler({ bot: "plain", title: "t", prompt: "p" }, {});
    }
    return { status: "done", text: "", sessionId: `s-${request.bot}`, durationMs: 0, rounds: 1, made: [], unread: [], ...(await during(request, seen)) };
  };
  const events = new EventLogs();
  const manager = new ConversationManager(at, events, { turn, link: async () => ({ state: "none" }) as const, models: choicesOf(at) });
  const { id } = manager.create();
  const say = async (text: string) => {
    manager.send(id, text);
    await manager.settled(id);
  };
  return { seen, say, log: () => manager.log(id).read() };
}

test.each(NOT_RUNNABLE)("CoS の控えが選べないプロバイダーなら、cam で代わりに動かさず、理由を1回だけ残す: %s", async (provider) => {
  const at = place();
  mkdirSync(at.home, { recursive: true });
  writeFileSync(modelChoiceFile(at.home), JSON.stringify({ provider, model: "opus" }));
  const { seen, say, log } = conversation(at);
  await say("1通目");
  expect(seen).toEqual([]);
  const finished = log().flatMap((event) => (event.kind === "run_finished" ? [event] : []));
  expect(finished.map(({ status }) => status)).toEqual(["error"]);
  expect(finished[0]!.detail).toContain("入力欄の左下");
  expect((await choicesOf(at).settings()).choice).toEqual({ provider });
});

test("bot の控えが選べないプロバイダーなら、その bot を動かさず、失敗として理由を残す", async () => {
  const at = place();
  mkdirSync(at.home, { recursive: true });
  writeFileSync(modelChoiceFile(at.home), JSON.stringify({ bots: { plain: { provider: "grok" } } }));
  const { seen, say, log } = conversation(at);
  await say("立てて");
  expect(seen.map(({ bot }) => bot)).not.toContain("plain");
  const job = log().find((event) => event.kind === "job_finished");
  expect(job).toMatchObject({ status: "error", botId: "plain" });
  expect(JSON.stringify(job)).toContain("設定画面で cam を選び直してください");
});

test("bot は始まりの選択のまま終わり、次に立てたときに新しい選択を使う", async () => {
  const at = place();
  await choicesOf(at).choose({ model: "opus" }, defaultsOf(at, "plain"));
  let changed = false;
  const { seen, say } = conversation(at, async (request) => {
    if (request.bot !== "plain" || changed) return;
    changed = true;
    await choicesOf(at).choose({ model: "haiku" }, defaultsOf(at, "plain"));
    // 読まれなかった文は、同じ bot の次の番で渡し直される。
    return { unread: request.letters };
  });
  await say("立てて");
  await say("立てて");
  expect(seen.filter(({ bot }) => bot === "plain").map(({ model }) => model)).toEqual(["opus", "opus", "haiku"]);
});

test("前の版の控え（model と effort だけ）は、そのまま CoS の選択として読む", async () => {
  const at = place();
  mkdirSync(at.home, { recursive: true });
  writeFileSync(modelChoiceFile(at.home), JSON.stringify({ model: "opus", effort: "high" }));
  expect(await choicesOf(at).resolve()).toEqual({ model: "opus", effort: "high" });
  expect(await choicesOf(at).resolve(defaultsOf(at, "plain"))).toBeUndefined();
});

test("一覧を取れなくても、プロバイダーと控えは返し、理由を付ける", async () => {
  const at = place();
  const broken = new ModelChoices(at, async () => {
    throw new Error("claude が無い");
  });
  const { providers, choice } = await broken.settings();
  expect(providers[0]).toMatchObject({ id: "cam", available: true, models: [] });
  expect(providers[0]!.reason).toContain("claude が無い");
  expect(choice).toEqual({});
});
