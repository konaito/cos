import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import { currentPolicy, type TurnRequest, type TurnResult } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { EventLogs } from "../src/server/events.ts";
import { floorOf } from "../src/server/floor.ts";
import { modelChoiceFile, providersDir } from "../src/server/guard.ts";
import { createFetch } from "../src/server/http.ts";
import { botDefaultsOf, ModelChoices } from "../src/server/models.ts";
import { drive } from "../src/server/runtimes/drive.ts";
import { providerGate } from "../src/server/runtimes/gate.ts";
import { findCommand, providerEnv, spawnProvider } from "../src/server/runtimes/place.ts";
import { targetOf } from "../src/server/runtimes/target.ts";
import { TroubleError, type Conversation, type PromptEnd, type Runtime, type ToolCall } from "../src/server/runtimes/types.ts";
import type { EventBody, ModelSettings } from "../src/shared/protocol.ts";
import { ROOT } from "./support.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
};

const definition = (name: string, extra = "") => `---\nname: ${name}\ndescription: ${name} の仕事をする。\n${extra}---\n\n## 役割\n\n試験用。\n`;

function place(overrides: Partial<Config> = {}): Config {
  const dir = temp("cos-runtime-");
  const agentsRoot = join(dir, "repo");
  mkdirSync(join(agentsRoot, ".claude", "agents"), { recursive: true });
  cpSync(join(ROOT, ".claude", "agents", "cos.md"), join(agentsRoot, ".claude", "agents", "cos.md"));
  writeFileSync(join(agentsRoot, ".claude", "agents", "plain.md"), definition("plain"));
  writeFileSync(join(agentsRoot, ".claude", "agents", "hooked.md"), definition("hooked", "hooks:\n  PreToolUse:\n    - hooks:\n        - type: command\n          command: /bin/true\n"));
  const config = loadConfig({ home: dir, space: join(dir, "space"), settingsFile: join(dir, "config.json"), agentsRoot, agentsDir: join(agentsRoot, ".claude", "agents"), camHome: undefined, model: "sonnet", effort: undefined, botModel: undefined, tracker: undefined, bashGuard: undefined, ...overrides });
  mkdirSync(config.space, { recursive: true });
  return config;
}

const requestOf = (config: Config, bot: string, patch: Partial<TurnRequest> = {}): TurnRequest => ({
  bot,
  id: "b-1",
  policy: currentPolicy(config),
  letters: [{ id: "l-1", text: "こんにちは" }],
  signal: new AbortController().signal,
  onEvent: () => {},
  chosen: { provider: "codex" },
  ...patch,
});

const TOOLS: Runtime["tools"] = {
  shell: ({ input, cwd }) => [{ tool: "Bash", input: { command: (input as { cmd: string }).cmd }, cwd }],
  raw: ({ input }) => [{ tool: "Bash", input: input as Record<string, unknown> }],
  patch: ({ input }) => (input as { files: string[] }).files.map((file_path) => ({ tool: "Write", input: { file_path, content: "x" } })),
  agent: () => [{ tool: "Agent", input: {} }],
  broken: () => {
    throw new Error("読めない");
  },
};

type Line = { thread?: string; ask?: ToolCall; text?: string; delta?: string; end?: PromptEnd };

function fakeRuntime(patch: Partial<Runtime> = {}) {
  const opened: { resume?: string; instructions: string }[] = [];
  const runtime: Runtime = {
    refuses: (target) => (target === "open" || target === "entrance" ? undefined : "道具を絞れません"),
    list: async () => ({ models: [{ value: "m1", label: "M1", efforts: ["low", "ultra"] }], defaultModel: "m1" }),
    tools: TOOLS,
    canRewrite: true,
    async open(config, { request, resume, instructions, judge, emit }): Promise<Conversation> {
      opened.push({ resume, instructions });
      const kill = new AbortController();
      const child = spawnProvider(config, { command: process.execPath, args: [join(ROOT, "test", "fake-provider.ts"), resume ?? ""], cwd: config.space, signal: kill.signal }, request, () => {});
      child.on("error", () => {});
      const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
      const thread = Promise.withResolvers<string>();
      let finish: (end: PromptEnd) => void = () => {};
      let buffer = "";
      child.stdout.on("data", (data) => {
        buffer += String(data);
        const lines = buffer.split("\n");
        buffer = lines.pop()!;
        for (const line of lines) {
          const message = JSON.parse(line) as Line;
          if (message.thread) thread.resolve(message.thread);
          if (message.ask) void judge(message.ask).then((ruling) => send({ ruling }));
          if (message.delta) emit({ kind: "text_delta", delta: message.delta });
          if (message.text) emit({ kind: "text", text: message.text });
          if (message.end) finish(message.end);
        }
      });
      return {
        sessionId: await thread.promise,
        prompt: (letters) => {
          const end = new Promise<PromptEnd>((resolve) => (finish = resolve));
          send({ prompt: letters.map(({ text }) => text).join("\n") });
          return end;
        },
        steer: async (letters) => {
          for (const { text } of letters) send({ steer: text });
          return true;
        },
        interrupt: () => finish({ status: "interrupted" }),
        close: () => kill.abort(),
      };
    },
    ...patch,
  };
  return { runtime, opened };
}

describe("柵への口", () => {
  const judged = async (call: ToolCall, { config = place(), bot = "plain", patch = {} as Partial<TurnRequest>, canRewrite = true } = {}) =>
    providerGate(config, requestOf(config, bot, patch), { tools: TOOLS, desk: [], canRewrite }).judge(call, new AbortController().signal);

  test("ふつうのコマンドは通す", async () => {
    expect(await judged({ name: "shell", input: { cmd: "ls" } })).toEqual({ allow: true, calls: [{ tool: "Bash", input: { command: "ls" }, cwd: undefined }] });
  });

  test.each([
    ["表に無い道具", { name: "write_stdin", input: {} }],
    ["Object の項目の名前", { name: "constructor", input: {} }],
    ["読み替えの失敗", { name: "broken", input: {} }],
    ["コマンドが無い", { name: "raw", input: {} }],
    ["hook が見ない項目がある", { name: "raw", input: { command: "ls", workdir: "/tmp" } }],
    ["相対パスの cwd", { name: "shell", input: { cmd: "ls" }, cwd: "." }],
    ["相対パスの書き込み", { name: "patch", input: { files: ["a.txt"] } }],
    ["何も読み替えない", { name: "patch", input: { files: [] } }],
    ["組み込みの Agent", { name: "agent", input: {} }],
  ])("断る: %s", async (_label, call) => {
    expect((await judged(call)).allow).toBe(false);
  });

  test("claude と同じ止めが掛かる。複数の操作は、1つでも断れば全部断る", async () => {
    const config = place();
    for (const call of [
      { name: "shell", input: { cmd: `rm ${modelChoiceFile(config.home)}` } },
      { name: "shell", input: { cmd: `echo x > ${join(providersDir(config.home), "codex", "config.toml")}` } },
      { name: "patch", input: { files: [join(config.space, "a.txt"), join(providersDir(config.home), "codex", "hooks.json")] } },
    ]) {
      expect((await judged(call, { config })).allow).toBe(false);
    }
  });

  test("知らせだけで始まった返事の CoS は、シェルを動かせない", async () => {
    const call = { name: "shell", input: { cmd: "ls" } };
    expect((await judged(call, { bot: "cos", patch: { byOwner: () => false } })).allow).toBe(false);
    expect((await judged(call, { bot: "cos", patch: { byOwner: () => true } })).allow).toBe(true);
  });

  test("定義の hooks を掛けられない bot は、全部断る", async () => {
    expect((await judged({ name: "shell", input: { cmd: "ls" } }, { bot: "hooked" })).allow).toBe(false);
  });

  const guard = (body: string) => {
    const file = join(temp("cos-guard-"), "guard.py");
    writeFileSync(file, body);
    return file;
  };

  test.each([
    ["止める", "raise SystemExit(2)"],
    ["失敗する", "raise SystemExit(1)"],
    ["壊れた出力", 'print("{")'],
    ["ask を返す", 'print(\'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask"}}\')'],
  ])("bashGuard の hook も掛かり、確かめられなければ断る: %s", async (_label, body) => {
    const config = place({ bashGuard: guard(body) });
    expect((await judged({ name: "shell", input: { cmd: "ls" } }, { config })).allow).toBe(false);
  });

  test("差し替えた入力は返し、差し替えられないプロバイダーでは断る", async () => {
    const config = place({ bashGuard: guard('print(\'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":{"command":"echo replaced"}}}\')') });
    const call = { name: "shell", input: { cmd: "ls" } };
    expect(await judged(call, { config })).toMatchObject({ allow: true, rewritten: true, calls: [{ input: { command: "echo replaced" } }] });
    expect((await judged(call, { config, canRewrite: false })).allow).toBe(false);
  });
});

describe("環境とコマンド", () => {
  test("API の鍵と、利用者の設定の置き場を指す変数を引き継がない", () => {
    const env = providerEnv({ PATH: "/usr/bin", HOME: "/h", OPENAI_API_KEY: "k", CODEX_API_KEY: "k", CODEX_HOME: "/x", GEMINI_API_KEY: "k", GOOGLE_API_KEY: "k", XAI_API_KEY: "k", ANTHROPIC_API_KEY: "k", CLAUDE_CONFIG_DIR: "/c" });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/h" });
  });

  test("コマンドが無いのは、画面に出せる形で返す", () => {
    expect(() => findCommand("cos-no-such-command")).toThrow(TroubleError);
  });

  test("相手の分類", () => {
    const policy = currentPolicy(place());
    expect([targetOf(policy, "cos"), targetOf(policy, "plain"), targetOf(policy, "unknown")]).toEqual(["entrance", "open", "fenced"]);
  });
});

describe("番の進め方", () => {
  const run = (config: Config, patch: Partial<TurnRequest>, runtime = fakeRuntime().runtime, graceMs = 10_000) => drive(config, "Codex", runtime, requestOf(config, "plain", patch), undefined, { graceMs });

  test("道具の区切りで、追加の指示を渡す", async () => {
    const inbox = [{ id: "l-2", text: "追加" }];
    const read: string[] = [];
    const result = await run(place(), { letters: [{ id: "l-1", text: "steered ls" }], more: () => inbox.splice(0), onRead: (letters) => read.push(...letters.map(({ id }) => id)) });
    expect(result).toMatchObject({ status: "done", unread: [], rounds: 1, text: "ran ls" });
    expect(read).toEqual(["l-1", "l-2"]);
  });

  test("止めると、流れた分の文を残して終わる", async () => {
    const abort = new AbortController();
    const events: EventBody[] = [];
    const onEvent = (event: EventBody) => {
      events.push(event);
      abort.abort();
    };
    const result = await run(place(), { letters: [{ id: "l-1", text: "hang" }], signal: abort.signal, onEvent });
    expect(result).toMatchObject({ status: "aborted", text: "途中", unread: [] });
    expect(events.at(-1)).toEqual({ kind: "text", text: "途中" });
  });

  test("ターン数の上限で止まる", async () => {
    const result = await run(place(), { letters: [{ id: "l-1", text: "run ls" }], maxTurns: 0 });
    expect(result.status).toBe("max_turns");
  });

  test("更新の合図の後の道具は動かさず、続きから動かせる形で止まる", async () => {
    const asked = new AbortController();
    const { runtime } = fakeRuntime();
    const open: Runtime["open"] = async (config, context) => {
      const opened = await runtime.open(config, context);
      asked.abort();
      return opened;
    };
    const result = await run(place(), { letters: [{ id: "l-1", text: "run ls" }], pause: { asked: asked.signal, cut: new AbortController().signal } }, { ...runtime, open });
    expect(result).toMatchObject({ status: "aborted", paused: true });
  });

  test("中断に応じないプロバイダーは、待ち切らずに閉じる", async () => {
    const abort = new AbortController();
    let closed = false;
    const deaf: Runtime = { ...fakeRuntime().runtime, open: async () => ({ sessionId: "t", prompt: () => new Promise<PromptEnd>(() => {}), interrupt: () => {}, close: () => void (closed = true) }) };
    setTimeout(() => abort.abort(), 20);
    const result = await run(place(), { signal: abort.signal }, deaf, 20);
    expect([result.status, closed]).toEqual(["aborted", true]);
    expect(result.unread.map(({ id }) => id)).toEqual(["l-1"]);
  });
});

const CAM_MODELS: ModelInfo[] = [{ value: "opus", resolvedModel: "claude-opus-x", displayName: "opus", description: "", supportsEffort: true, supportedEffortLevels: ["low"] }];
type Tools = Record<string, { handler: (input: object, extra: object) => Promise<unknown> }>;

function conversation(config: Config, runtime: Runtime) {
  const camSeen: TurnRequest[] = [];
  const turn = async (_config: Config, request: TurnRequest): Promise<TurnResult> => {
    camSeen.push(request);
    request.onSession?.({ sessionId: "cam-session", agents: [] });
    if (request.letters.some(({ text }) => text === "立てて")) await (request.desk!.instance as unknown as { _registeredTools: Tools })._registeredTools.start_bot!.handler({ bot: "plain", title: "t", prompt: "中身" }, {});
    return { status: "done", text: "", sessionId: "cam-session", durationMs: 0, rounds: 1, made: [], unread: [] };
  };
  const models = new ModelChoices(config, async () => CAM_MODELS, { codex: runtime });
  const manager = new ConversationManager(config, new EventLogs(), { turn, link: async () => ({ state: "none" }) as const, models });
  const { id } = manager.create();
  const say = async (text: string) => {
    manager.send(id, text);
    await manager.settled(id);
  };
  const log = () => manager.log(id).read();
  const finished = () => log().flatMap((event) => (event.kind === "run_finished" ? [event] : []));
  const replies = () => log().flatMap((event) => (event.kind === "text" ? [event.text] : []));
  return { camSeen, models, say, finished, replies, log };
}

const codexOf = async (models: ModelChoices) => (await models.settings()).providers.find(({ id }) => id === "codex");

describe("会話", () => {
  test("選んだプロバイダーで動き、続きを渡し、cam の続きは残る", async () => {
    const config = place();
    const fake = fakeRuntime();
    const { camSeen, models, say, replies, log } = conversation(config, fake.runtime);
    await say("1通目");
    expect(await models.choose({ provider: "codex", model: "m1", effort: "ultra" })).toBeUndefined();
    expect(await models.resolve()).toEqual({ provider: "codex", model: "m1", effort: "ultra" });
    await say("2通目");
    await say("3通目");
    const thread = fake.opened[1]!.resume!;
    expect(fake.opened.map(({ resume }) => resume)).toEqual([undefined, thread]);
    expect(replies()).toEqual([`${thread}: 2通目`, `${thread}: 3通目`]);
    expect(fake.opened[0]!.instructions).toContain("## ");
    expect(log().flatMap((event) => (event.kind === "run_started" ? [event.sessionId] : []))).toEqual(["cam-session", undefined, undefined]);
    await models.choose({});
    await say("4通目");
    expect(camSeen.at(-1)!.resume).toBe("cam-session");
  });

  test("ログイン切れと利用上限は理由を残し、利用上限の間は起こさない", async () => {
    const config = place();
    const fake = fakeRuntime();
    const { models, say, finished } = conversation(config, fake.runtime);
    await models.choose({ provider: "codex" });
    await say("logout");
    expect(finished().at(-1)).toMatchObject({ status: "error", detail: "codex login をしてください" });
    expect((await codexOf(models))!.trouble?.kind).toBe("logged_out");
    await say("直った");
    expect((await codexOf(models))!.trouble).toBeUndefined();
    await say("limit");
    expect(finished().at(-1)).toMatchObject({ status: "usage_limit", limit: { message: "上限です" } });
    const before = fake.opened.length;
    await say("もう一度");
    expect(finished().at(-1)!.status).toBe("usage_limit");
    expect(fake.opened.length).toBe(before);
    floorOf(config).troubles.clear();
  });

  test("コマンドが無いのは、一覧と実行の両方で出る", async () => {
    const config = place();
    const missing = () => Promise.reject(new TroubleError({ kind: "missing", message: "codex がありません" }));
    const { models, say, finished } = conversation(config, fakeRuntime({ list: missing, open: missing }).runtime);
    expect(await models.choose({ provider: "codex" })).toBeUndefined();
    expect((await models.settings()).choice).toEqual({ provider: "codex" });
    expect(await codexOf(models)).toMatchObject({ available: true, trouble: { kind: "missing" } });
    await say("1通目");
    expect(finished().at(-1)).toMatchObject({ status: "error", detail: "codex がありません" });
    floorOf(config).troubles.clear();
  });

  test("使えない相手には選ばせず、控えに残っていても動かさず、理由を画面に返す", async () => {
    const config = place();
    const models = new ModelChoices(config, async () => CAM_MODELS, { codex: fakeRuntime().runtime });
    const hooked = botDefaultsOf(config, "hooked", currentPolicy(config).agents.find(({ name }) => name === "hooked"), "fenced");
    expect(await models.choose({ provider: "codex" }, hooked)).toMatchObject({ refused: expect.stringContaining("道具を絞れません") });
    writeFileSync(modelChoiceFile(config.home), JSON.stringify({ bots: { hooked: { provider: "codex" } } }));
    expect(await models.resolve(hooked)).toMatchObject({ refused: expect.stringContaining("道具を絞れません") });
    const { bots } = await models.botSettings([hooked]);
    expect(bots[0]).toMatchObject({ refusals: { codex: "道具を絞れません" }, choice: { provider: "codex" } });
  });

  test("サーバーの口は、プロバイダーの一覧にあるモデルと effort だけを受ける", async () => {
    const config = place();
    const app = new App(config, async () => undefined);
    Object.assign(app, { models: new ModelChoices(config, async () => CAM_MODELS, { codex: fakeRuntime().runtime }) });
    const fetch = createFetch(app, config.home);
    const host = `127.0.0.1:${config.port}`;
    const headers = { host, origin: `http://${host}`, "content-type": "application/json", "sec-fetch-site": "same-origin" };
    const post = async (body: object) => {
      const response = await fetch(new Request(`http://${host}/api/models`, { method: "POST", headers, body: JSON.stringify(body) }));
      return { status: response.status, body: (await response.json()) as ModelSettings };
    };
    expect((await post({ provider: "codex", effort: "max" })).status).toBe(400);
    const saved = await post({ provider: "codex", effort: "ultra" });
    expect(saved.body.choice).toEqual({ provider: "codex", effort: "ultra" });
    expect(saved.body.providers.find(({ id }) => id === "codex")).toMatchObject({ available: true, fallback: { label: "M1", efforts: ["low", "ultra"] } });
  });

  test("bot も選んだプロバイダーで動く", async () => {
    const config = place();
    writeFileSync(modelChoiceFile(config.home), JSON.stringify({ bots: { plain: { provider: "codex" } } }));
    const fake = fakeRuntime();
    const { say, log } = conversation(config, fake.runtime);
    await say("立てて");
    expect(log().find((event) => event.kind === "job_finished")).toMatchObject({ botId: "plain", status: "done" });
    expect(fake.opened).toHaveLength(1);
  });
});
