import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolViolation } from "../src/server/access.ts";
import { clashes, copyDefaults, readAgents } from "../src/server/agents.ts";
import type { Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { EventLogs } from "../src/server/events.ts";
import { denyAgentsDirWrites } from "../src/server/guard.ts";
import { parseSettings } from "../src/server/settings.ts";
import { foreignAgents } from "../src/server/space.ts";
import { defaults, local, policyOf, ROOT, signal, SPACE, type HookOutput } from "./support.ts";

const verdict = (tool: string, name: string, rules: ReturnType<typeof policyOf>, input: unknown = { file_path: "/tmp/a" }) => toolViolation(tool, input, "/tmp", name, false, rules);

describe("追加の bot の権限", () => {
  const full = local("extra", "tools: Read, Write, Edit, Bash, WebFetch\ncos-access: write");
  test("何も書かなければ読むだけ。定義に cos-access と書いても広がらない", () => {
    const rules = policyOf([...defaults, full]);
    for (const tool of ["Write", "Edit", "Bash", "WebFetch", "Agent", "mcp__x__y"]) expect(verdict(tool, "extra", rules)).toBeString();
    for (const tool of ["Read", "Grep", "Glob"]) expect(verdict(tool, "extra", rules)).toBeUndefined();
    expect(rules.missing(full)).toBe("write");
  });
  test("設定で許したときだけ広がる", () => {
    const rules = policyOf([...defaults, full], { extra: { access: "write" } });
    expect(verdict("Write", "extra", rules)).toBeUndefined();
    expect(rules.missing(full)).toBeUndefined();
  });
  test("Web だけの bot は Web を読めるが、手元と Web の両方は許しが要る", () => {
    const web = local("web", "tools: WebSearch, WebFetch");
    const both = local("both", "tools: Read, WebFetch");
    const rules = policyOf([web, both]);
    expect(verdict("WebFetch", "web", rules)).toBeUndefined();
    expect(rules.missing(web)).toBeUndefined();
    expect(verdict("WebFetch", "both", rules)).toBeString();
    expect(rules.missing(both)).toBe("read");
  });
  test("hook や MCP を書いた定義と、道具を書かない定義は、書き込みの許しが要ると出す", () => {
    for (const fields of ["tools: Read\nhooks: {}", "tools: Read\nmcpServers: {}", ""]) {
      const agent = local("odd", fields);
      expect(policyOf([agent]).missing(agent)).toBe("write");
    }
  });
  test("設定に manage や implement は書けない", () => {
    expect(() => parseSettings({ bots: { extra: { access: "manage" } } })).toThrow("bots.extra.access");
    expect(() => parseSettings({ bots: { extra: { acess: "write" } } })).toThrow();
  });
  test("標準の bot の権限は、設定では変わらない", () => {
    expect(policyOf(defaults, { progress: { access: "write" } }).of("progress").access).toBe("read");
  });
  test("知らない名前と、名前の無い呼び出しは、いちばん狭い", () => {
    expect(verdict("Bash", "ghost", policyOf(defaults))).toBeString();
    expect(policyOf(defaults).of("constructor").access).toBe("none");
  });
  test("researcher が書けるのは、自分の記憶だけ", () => {
    const rules = policyOf(defaults);
    expect(verdict("Write", "researcher", rules, { file_path: join(SPACE, ".claude/agent-memory/researcher/MEMORY.md") })).toBeUndefined();
    expect(verdict("Write", "researcher", rules, { file_path: join(SPACE, ".claude/agent-memory/skill-publisher/MEMORY.md") })).toBeString();
  });
});

describe("名前の重なり", () => {
  const twin = local("researcher", "tools: Bash");
  test("標準の bot と重なったら見つけ、どちらにも権限を付けない", () => {
    const agents = [...defaults, twin];
    expect(clashes(agents)).toEqual([{ name: "researcher", files: ["researcher.md", "local/researcher.md"], replacesDefault: true }]);
    expect(policyOf(agents, { researcher: { access: "write" } }).of("researcher").access).toBe("none");
  });

  test("重なったままの1通は、claude を呼ばずに理由を返す", async () => {
    const root = mkdtempSync(join(tmpdir(), "cos-clash-"));
    const agentsDir = join(root, "defs", ".claude", "agents");
    mkdirSync(join(agentsDir, "local"), { recursive: true });
    copyDefaults(join(ROOT, ".claude", "agents"), agentsDir);
    writeFileSync(join(agentsDir, "local", "mine.md"), twin.raw);
    const home = join(root, "home");
    const config = { home, space: join(home, "space"), agentsRoot: join(root, "defs"), agentsDir, settingsFile: join(home, "config.json"), claude: "/bin/false", github: { trusted: [], ownRepos: [], privatePatterns: [] }, maxTurns: 1, maxBots: 2, timeoutMs: 5000 } as unknown as Config;
    const manager = new ConversationManager(config, new EventLogs());
    const conversation = manager.create();
    const sent = manager.send(conversation.id, "こんにちは");
    if (!sent.accepted) throw new Error(sent.reason);
    await manager.settled(conversation.id);
    expect(manager.get(conversation.id)?.lastStatus).toBe("error");
    expect(JSON.stringify(manager.log(conversation.id).read())).toContain("local/mine.md");
  });
});

test("作業場所の側の定義を見つける", () => {
  const home = mkdtempSync(join(tmpdir(), "cos-foreign-"));
  const space = join(home, ".cos", "space");
  const planted = join(home, ".cos", ".claude", "agents");
  mkdirSync(planted, { recursive: true });
  mkdirSync(space, { recursive: true });
  expect(foreignAgents(space, home)).toEqual([]);
  writeFileSync(join(planted, "researcher.md"), "---\nname: researcher\ndescription: x\n---\n");
  expect(foreignAgents(space, home)).toEqual([join(planted, "researcher.md")]);
});

test("どの bot も、設定ファイルと追加の定義を書けない", async () => {
  const places = { agentsRoot: ROOT, home: "/nowhere/a/.cos", space: "/nowhere/a/.cos/space", settingsFile: "/nowhere/a/.cos/config.json" };
  const rules = policyOf([...defaults, local("extra")], { extra: { access: "write" } });
  const decide = async (agent_type: string, tool_name: string, tool_input: unknown) =>
    ((await denyAgentsDirWrites(rules, places)({ hook_event_name: "PreToolUse", cwd: "/tmp", agent_type, tool_name, tool_input } as never, "t", signal)) as HookOutput).hookSpecificOutput?.permissionDecision;
  for (const name of ["extra", "implementer", "skill-publisher"]) {
    for (const file_path of ["/nowhere/a/.cos/config.json", join(ROOT, ".claude/agents/local/x.md"), "/nowhere/a/.cos/space/.claude/agents/x.md", "/nowhere/a/.cos/.claude/agents/x.md"]) {
      expect(await decide(name, "Write", { file_path })).toBe("deny");
    }
    expect(await decide(name, "Bash", { command: "echo '{}' > /nowhere/a/.cos/config.json" })).toBe("deny");
  }
});

test("追加の定義は、git に追跡されていない", () => {
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", ROOT, ...args], { stdout: "pipe", stderr: "pipe" });
  expect(git("ls-files", ".claude/agents/local").stdout.toString()).toBe("");
  expect(git("check-ignore", ".claude/agents/local/x.md").exitCode).toBe(0);
});

test("標準の定義は全部読み込め、名前が重ならず、ファイル名と同じ", () => {
  const agents = readAgents(join(ROOT, ".claude", "agents")).filter((agent) => agent.origin === "default");
  expect(clashes(agents)).toEqual([]);
  for (const agent of agents) {
    expect(agent.loadable).toBe(true);
    expect(agent.file).toBe(`${agent.name}.md`);
    if (!agent.entrance) expect(policyOf(agents).of(agent.name).access).not.toBe("none");
  }
});
