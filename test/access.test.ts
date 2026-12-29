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
import { defaults, define, FENCED, local, policyOf, ROOT, signal, SPACE, type HookOutput } from "./support.ts";

const verdict = (tool: string, name: string, rules: ReturnType<typeof policyOf>, input: unknown = { file_path: "/tmp/a" }) => toolViolation(tool, input, "/tmp", name, false, rules);

describe("bot の権限", () => {
  const extra = local("extra", "tools: Read\ndisallowedTools: Bash\ncos-access: read");
  const ANY = ["Read", "Write", "Edit", "Bash", "WebFetch", "Skill", "mcp__x__y"];

  test("設定が無ければ、定義の tools や cos-access に関係なく、何でも使える", () => {
    const rules = policyOf([...defaults, extra]);
    for (const name of ["extra", "progress", "skill-publisher", "implementer", "verifier", "dev-manager"]) {
      expect(rules.of(name).fenced).toBe(false);
      for (const tool of ANY) expect(verdict(tool, name, rules)).toBeUndefined();
    }
  });
  test("定義の cos-access は、役だけを決める", () => {
    const rules = policyOf([...defaults, local("boss", "cos-access: manage")]);
    expect(["dev-manager", "implementer", "verifier", "progress", "boss"].map((name) => rules.of(name).access)).toEqual(["manage", "implement", "verify", "write", "write"]);
  });
  test("組み込みの Agent と、add_bot は、どの bot も使わない。bot を立てられるのはマネージャーだけ", () => {
    const rules = policyOf([...defaults, extra]);
    for (const tool of ["Agent", "Task", "mcp__cos__add_bot"]) expect(verdict(tool, "extra", rules)).toBeString();
    expect(verdict("mcp__cos__start_bot", "extra", rules)).toBeString();
    expect(verdict("mcp__cos__start_bot", "dev-manager", rules)).toBeUndefined();
  });
  test("入口の CoS は、設定に何を書いても bot を立てる道具だけ", () => {
    const settings: Parameters<typeof policyOf>[1][] = [{}, { cos: { access: "write" } }];
    for (const bots of settings) {
      const rules = policyOf(defaults, bots);
      expect(toolViolation("Bash", {}, "/tmp", "cos", true, rules)).toBeString();
      expect(toolViolation("mcp__cos__start_bot", {}, "/tmp", "cos", true, rules)).toBeUndefined();
    }
  });
  test.each(["none", "read", "write"] as const)("設定の %s は、何も書かないのと同じ", (access) => {
    for (const agent of [extra, ...defaults]) expect(policyOf([agent], { [agent.name]: { access } }).of(agent.name)).toEqual(policyOf([agent]).of(agent.name));
  });
  test("役の無い標準の bot に fenced を掛けると、手元を読むだけ", () => {
    const rules = policyOf([define("bare"), define("bare-too")], { bare: { access: "fenced" }, "bare-too": { access: "fenced" } });
    for (const name of ["bare", "bare-too"]) {
      for (const tool of ["Write", "Edit", "Bash", "WebFetch", "mcp__x__y"]) expect(verdict(tool, name, rules)).toBeString();
      for (const tool of ["Read", "Grep", "Glob"]) expect(verdict(tool, name, rules)).toBeUndefined();
    }
  });
  test("読む役の bot に fenced を掛けると、読むことと自分の記憶への書き込みだけ", () => {
    const rules = policyOf([define("skill-publisher", "cos-access: read\nmemory: project")], { "skill-publisher": { access: "fenced" } });
    for (const tool of ["Bash", "WebFetch", "Read"]) expect(verdict(tool, "skill-publisher", rules)).toBeUndefined();
    expect(verdict("mcp__x__y", "skill-publisher", rules)).toBeString();
    expect(verdict("Write", "skill-publisher", rules, { file_path: join(SPACE, ".claude/agent-memory/skill-publisher/MEMORY.md") })).toBeUndefined();
    expect(verdict("Write", "skill-publisher", rules, { file_path: join(SPACE, ".claude/agent-memory/researcher/MEMORY.md") })).toBeString();
  });
  test("設定の fenced は、定義の役の柵を掛ける", () => {
    const rules = policyOf([...defaults, extra], FENCED);
    expect(["progress", "implementer"].map((name) => [rules.of(name).access, rules.of(name).fenced])).toEqual([["read", true], ["implement", true]]);
    expect(policyOf([extra], { extra: { access: "fenced" } }).of("extra")).toMatchObject({ access: "write", fenced: true });
  });
  test("設定に manage や implement は書けない", () => {
    expect(() => parseSettings({ bots: { extra: { access: "manage" } } })).toThrow("bots.extra.access");
    expect(() => parseSettings({ bots: { extra: { acess: "write" } } })).toThrow();
  });
  test("知らない名前と、名前の無い呼び出しは、いちばん狭い", () => {
    expect(verdict("Bash", "ghost", policyOf(defaults))).toBeString();
    expect(policyOf(defaults).of("constructor")).toMatchObject({ access: "none", fenced: true });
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
    const config = { home, space: join(home, "space"), agentsRoot: join(root, "defs"), agentsDir, settingsFile: join(home, "config.json"), claude: "/bin/false", github: { trusted: [], ownRepos: [], privatePatterns: [] }, maxTurns: 1, maxBots: 2 } as unknown as Config;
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

test("柵を掛けた bot は、設定ファイルと追加の定義を書けない", async () => {
  const places = { agentsRoot: ROOT, home: "/nowhere/a/.cos", space: "/nowhere/a/.cos/space", settingsFile: "/nowhere/a/.cos/config.json" };
  const rules = policyOf([...defaults, local("extra")], { ...FENCED, extra: { access: "fenced" } });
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
