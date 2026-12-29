import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unrestricted } from "../src/server/agents.ts";
import { Claims } from "../src/server/claims.ts";
import { currentPolicy, sessionOptions } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { serveClaims } from "../src/server/trackerguard.ts";
import { define, defaults, ROOT, signal, tracker, type HookOutput } from "./support.ts";

const root = mkdtempSync(join(tmpdir(), "cos-full-"));
const config: Config = { ...loadConfig({ home: root, space: join(root, "space"), settingsFile: join(root, "config.json"), agentsRoot: ROOT }), camHome: undefined, tracker: undefined, bashGuard: undefined };
const optionsOf = (bot: string, settings: object = {}) => {
  writeFileSync(config.settingsFile, JSON.stringify(settings));
  return sessionOptions(config, "/bin/false", { bot, id: "b-1", policy: currentPolicy(config) });
};

// 組み立てた PreToolUse の hook を全部通して、最初に口を出した hook の返事を返す。
async function through(options: ReturnType<typeof optionsOf>, bot: string, tool_name: string, tool_input: object) {
  for (const { matcher, hooks } of options.hooks!.PreToolUse!) {
    if (matcher !== undefined && !new RegExp(`^(${matcher})$`).test(tool_name)) continue;
    for (const hook of hooks) {
      const output = (await hook({ hook_event_name: "PreToolUse", cwd: config.space, agent_type: bot, tool_name, tool_input } as never, "t", signal)) as HookOutput;
      if (output.hookSpecificOutput) return output.hookSpecificOutput;
    }
  }
  return undefined;
}

describe("設定を書いていない bot の起動", () => {
  test("利用者の設定と MCP を読み、定義の tools を外す", () => {
    const options = optionsOf("progress");
    expect(options.settingSources).toEqual(["user", "project", "local"]);
    expect(options.strictMcpConfig).toBe(false);
    expect(options.disallowedTools).toEqual(["Agent", "Task"]);
    expect(options.env!.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS).toBeUndefined();
    expect(options.env!.CLAUDE_CODE_SHELL_PREFIX).toBeUndefined();
    const definition = options.agents!.progress!;
    expect(definition.tools).toBeUndefined();
    expect(definition.disallowedTools).toBeUndefined();
    expect(definition.prompt).toContain("進み具合");
  });

  // 柵が止める操作の細かい例は各柵の試験にある。ここは、柵の hook が付かないことを見る。
  const calls: [string, object][] = [
    ["Bash", { command: "touch /tmp/outside" }],
    ["Write", { file_path: join(root, "config.json") }],
    ["Write", { file_path: join(ROOT, "README.md") }],
    ["WebFetch", { url: "https://github.com/alice/open/issues/1" }],
    ["Skill", { skill: "gog" }],
    ["mcp__mine__do", {}],
  ];
  test.each(calls)("%s を cos の hook は止めず、書き換えない: %o", async (tool, input) => {
    expect(await through(optionsOf("progress"), "progress", tool, input)).toBeUndefined();
  });

  test("Agent は止める", async () => {
    expect((await through(optionsOf("progress"), "progress", "Agent", {}))?.permissionDecision).toBe("deny");
  });

  test("skill の中で別の agent_type になっても、柵は掛からない", async () => {
    expect(await through(optionsOf("progress"), "general-purpose", "Bash", { command: "touch a" })).toBeUndefined();
  });

  // 利用者の設定を読むと、利用者のスキル、plugin、hook、MCP が、柵の外から入る。
  const narrowed = ["none", "read", "fenced"].flatMap((access) => ["progress", "implementer", "verifier", "dev-manager"].map((bot) => [bot, access] as const));
  test.each(narrowed)("%s を設定で %s にすると、定義の tools と柵が効き、利用者の物を読まない", (bot, access) => {
    const options = optionsOf(bot, { bots: { [bot]: { access } } });
    expect(options.agents).toBeUndefined();
    expect(options.hooks!.PreToolUse!.length).toBeGreaterThan(5);
    expect(options.settingSources).toEqual(["project"]);
    expect(options.strictMcpConfig).toBe(true);
    expect(options.env!.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS).toBe("1");
  });

  test("入口の CoS は、利用者の設定と MCP を読まず、道具を広げない", () => {
    const options = optionsOf("cos");
    expect(options.settingSources).toEqual(["project"]);
    expect(options.strictMcpConfig).toBe(true);
    expect(options.env!.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS).toBe("1");
    expect(options.agents).toBeUndefined();
  });
});

describe("定義の絞り込みを外す", () => {
  test("絞り込みの無い定義は、ファイルのまま使う", () => expect(unrestricted(define("open"))).toBeUndefined());
  test("ほかの項目と、本文と、hooks は残す", () => {
    const agent = define("narrow", "tools: Read\nmemory: project\nskills: gog\nmcpServers:\n  - mine\nhooks:\n  PreToolUse: []");
    expect(unrestricted(agent)).toEqual({ definition: { description: "x", prompt: "", memory: "project", skills: ["gog"], mcpServers: ["mine"] }, hooks: { PreToolUse: [] } });
  });
  test("標準の定義は全部、本文を残して道具の指定を外せる", () => {
    for (const agent of defaults.filter((candidate) => !candidate.entrance)) expect(unrestricted(agent)!.definition.prompt.length).toBeGreaterThan(100);
  });
});

describe("柵の無い bot の担当", () => {
  const input = (command: string) => ({ hook_event_name: "PreToolUse", cwd: "/tmp", tool_name: "Bash", tool_input: { command } }) as never;
  const serve = (code: number) => {
    const calls: string[][] = [];
    const claims = new Claims("cos:c:b", async (args) => (calls.push(args), { code, text: "返事" }), () => {});
    const hook = serveClaims(tracker, claims);
    return { calls, ask: async (command: string) => ((await hook(input(command), "t", signal)) as HookOutput).hookSpecificOutput };
  };
  const claim = `bun ${tracker.script} claim alice/open#3`;

  test("担当は、サーバーが取って返事を見せる", async () => {
    const { calls, ask } = serve(0);
    const output = await ask(claim);
    expect(output?.updatedInput?.command).toContain("返事");
    expect(calls).toEqual([["claim", "alice/open#3", "--session", "cos:c:b:open-3"]]);
  });

  test("担当がいるときは、止めずに、いたことを見せる", async () => {
    const output = await serve(2).ask(claim);
    expect(output?.permissionDecision).toBe("allow");
    expect(output?.updatedInput?.command).toContain("担当を取れなかった");
  });

  test.each(["ls", `${claim} --session x`, `cd /tmp && ${claim}`, `bun ${tracker.script} note alice/open#3 x`])("ほかの形は、そのまま動く: %s", async (command) => {
    const { calls, ask } = serve(0);
    expect(await ask(command)).toBeUndefined();
    expect(calls).toEqual([]);
  });
});
