import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentPolicy, type TurnRequest } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { providerGate } from "../src/server/runtimes/gate.ts";
import type { DeskTool, Runtime, ToolCall } from "../src/server/runtimes/types.ts";
import { ROOT } from "./support.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const definition = (name: string, extra: string) => `---\nname: ${name}\ndescription: ${name} の仕事をする。\n${extra}---\n\n## 役割\n\n試験用。\n`;

function place(bots: Record<string, string>, settings: object = {}, overrides: Partial<Config> = {}): Config {
  const dir = mkdtempSync(join(tmpdir(), "cos-gate-"));
  roots.push(dir);
  const agents = join(dir, "repo", ".claude", "agents");
  mkdirSync(agents, { recursive: true });
  cpSync(join(ROOT, ".claude", "agents"), agents, { recursive: true, filter: (source) => !source.endsWith("local") });
  for (const [name, extra] of Object.entries(bots)) writeFileSync(join(agents, `${name}.md`), definition(name, extra));
  writeFileSync(join(dir, "config.json"), JSON.stringify(settings));
  const config = loadConfig({ home: dir, space: join(dir, "space"), settingsFile: join(dir, "config.json"), agentsRoot: join(dir, "repo"), agentsDir: agents, camHome: undefined, model: "sonnet", effort: undefined, botModel: undefined, tracker: undefined, bashGuard: undefined, ...overrides });
  mkdirSync(config.space, { recursive: true });
  return config;
}

const TOOLS: Runtime["tools"] = {
  shell: () => [{ tool: "Bash", input: { command: "ls" } }],
  read: ({ input }) => [{ tool: "Read", input: input as Record<string, unknown> }],
  write: ({ input }) => [{ tool: "Write", input: input as Record<string, unknown> }],
};

function judged(config: Config, bot: string, call: ToolCall, desk: DeskTool[] = []) {
  const request: TurnRequest = { bot, id: "b-1", policy: currentPolicy(config), letters: [], signal: new AbortController().signal, onEvent: () => {}, byOwner: () => true };
  return providerGate(config, request, { tools: TOOLS, desk, canRewrite: true }).judge(call, new AbortController().signal);
}

const deskTool = (name: string): DeskTool => ({ name: `mcp__cos__${name}`, description: "", inputSchema: {}, accepts: () => true, call: async () => ({ text: "", isError: false }) });
const verify = (extra: string) => place({ narrow: `cos-access: verify\n${extra}` }, { bots: { narrow: { access: "fenced" } } });

describe("定義の tools と disallowedTools", () => {
  test("一覧に無い道具と、断ると書いた道具は、柵を掛けた bot で通さない", async () => {
    const config = verify("tools: Read\ndisallowedTools: Bash, Write\n");
    expect((await judged(config, "narrow", { name: "shell", input: {} })).allow).toBe(false);
    expect((await judged(config, "narrow", { name: "write", input: { file_path: join(config.space, "a"), content: "" } })).allow).toBe(false);
    expect((await judged(config, "narrow", { name: "read", input: { file_path: join(config.space, "a") } })).allow).toBe(true);
  });

  test("中身を絞る形は掛けられないので、その道具を通さない", async () => {
    for (const extra of ["tools: Bash(git *), Read\n", "disallowedTools: Bash(rm *)\n"]) {
      expect((await judged(verify(extra), "narrow", { name: "shell", input: {} })).allow).toBe(false);
    }
  });

  test("CoS の道具も、一覧で見る", async () => {
    const config = place({ lead: "cos-access: manage\ntools: mcp__cos__list_bots\n", all: "cos-access: manage\ntools: mcp__cos\n" });
    const desk = [deskTool("start_bot"), deskTool("list_bots")];
    const fenced = place({ lead: "cos-access: manage\ntools: mcp__cos__list_bots\n" }, { bots: { lead: { access: "fenced" } } });
    expect((await judged(fenced, "lead", { name: "mcp__cos__start_bot", input: {} }, desk)).allow).toBe(false);
    expect((await judged(fenced, "lead", { name: "mcp__cos__list_bots", input: {} }, desk)).allow).toBe(true);
    // 柵を掛けていない bot は、claude と同じく定義の一覧で絞らない。
    expect((await judged(config, "lead", { name: "mcp__cos__start_bot", input: {} }, desk)).allow).toBe(true);
  });

  test("標準の定義の CoS とマネージャーは、bot を扱う道具を使える", async () => {
    const config = place({});
    for (const bot of ["cos", "dev-manager", "bot-maker"]) {
      for (const name of ["start_bot", "list_bots", "tell_bot", "stop_bot"]) {
        expect((await judged(config, bot, { name: `mcp__cos__${name}`, input: {} }, [deskTool(name)])).allow).toBe(true);
      }
    }
  });
});

describe("定義の hooks と matcher", () => {
  const hooks = (event: string) => `hooks:\n  ${event}:\n    - hooks:\n        - type: command\n          command: exit 0\ntools: Bash\n`;

  test("PreToolUse のほかの hook は掛けられないので、全部断る", async () => {
    expect((await judged(place({ hooked: hooks("PreToolUse") }), "hooked", { name: "shell", input: {} })).allow).toBe(true);
    expect((await judged(place({ hooked: hooks("PostToolUse") }), "hooked", { name: "shell", input: {} })).allow).toBe(false);
  });

  test.each([
    ["ash", false],
    ["Bas.", true],
    ["Write|Bash", true],
    ["Write, Bash", true],
    ["(Write|Bas)", true],
    ["^Bas$", false],
  ])("matcher は Claude Code と同じに当てる: %s", async (matcher, hit) => {
    const config = place({ hooked: `hooks:\n  PreToolUse:\n    - matcher: ${JSON.stringify(matcher)}\n      hooks:\n        - type: command\n          command: exit 2\ntools: Bash\n` });
    expect((await judged(config, "hooked", { name: "shell", input: {} })).allow).toBe(!hit);
  });
});
