import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyDefaults } from "../src/server/agents.ts";
import { currentPolicy, sessionOptions } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { ownPlace } from "../src/server/contract.ts";
import { saveSettings, settingsView } from "../src/server/settingsscreen.ts";
import { ROOT, signal, type HookOutput } from "./support.ts";

// 前の版の設定ファイルには、狭める指定と agy が残っている。
const root = mkdtempSync(join(tmpdir(), "cos-old-settings-"));
const agentsRoot = join(root, "cos");
const config: Config = { ...loadConfig({ home: root, space: join(root, "space"), settingsFile: join(root, "config.json"), agentsRoot }), camHome: undefined, tracker: undefined, bashGuard: undefined };
afterAll(() => rmSync(root, { recursive: true, force: true }));

copyDefaults(join(ROOT, ".claude", "agents"), config.agentsDir);
const ADDED = {
  "old-reader": "tools: Read",
  "old-writer": "tools: WebFetch\ndisallowedTools: Bash, Write",
  "old-blind": "tools: Read\ncos-access: research",
  "added-later": "tools: Grep",
};
mkdirSync(join(config.agentsDir, "local"), { recursive: true });
for (const [name, fields] of Object.entries(ADDED)) writeFileSync(join(config.agentsDir, "local", `${name}.md`), `---\nname: ${name}\ndescription: x\n${fields}\n---\n\n本文\n`);

const agents = () => currentPolicy(config).agents.filter((agent) => !agent.entrance && agent.name !== "researcher");
const kept = (access: string) => ({ access, notes: "この bot への事情", scripts: ["~/bin/report.sh"], agy: "~/.local/bin/agy" });
const written = {
  bots: {
    "old-reader": kept("read"),
    "old-writer": kept("write"),
    "old-blind": kept("none"),
    progress: kept("read"),
    implementer: kept("none"),
    verifier: kept("read"),
    "dev-manager": kept("none"),
    "skill-publisher": kept("write"),
    "bot-maker": kept("read"),
    researcher: kept("write"),
  },
};
writeFileSync(config.settingsFile, JSON.stringify(written));

const optionsOf = (bot: string) => sessionOptions(config, "/bin/false", { bot, id: "b-1", policy: currentPolicy(config) });

async function stopped(bot: string, tool_name: string, tool_input: object): Promise<boolean> {
  for (const { matcher, hooks } of optionsOf(bot).hooks!.PreToolUse!) {
    if (matcher !== undefined && !new RegExp(`^(${matcher})$`).test(tool_name)) continue;
    for (const hook of hooks) {
      const output = (await hook({ hook_event_name: "PreToolUse", cwd: config.space, agent_type: bot, tool_name, tool_input } as never, "t", signal)) as HookOutput;
      if (output.hookSpecificOutput?.permissionDecision === "deny") return true;
    }
  }
  return false;
}

async function expectUnrestricted(bot: string) {
  const options = optionsOf(bot);
  expect([bot, currentPolicy(config).of(bot).fenced]).toEqual([bot, false]);
  expect(options.settingSources).toEqual(["user", "project", "local"]);
  expect(options.strictMcpConfig).toBe(false);
  expect(options.agents?.[bot]?.tools).toBeUndefined();
  expect(options.agents?.[bot]?.disallowedTools).toBeUndefined();
  const calls: [string, object][] = [["Bash", { command: "touch made" }], ["Write", { file_path: join(root, "made.json") }], ["Edit", { file_path: join(root, "made.json") }], ["WebFetch", { url: "https://example.com/" }], ["Skill", { skill: "x" }], ["mcp__mine__do", {}]];
  for (const [tool, input] of calls) expect([bot, tool, await stopped(bot, tool, input)]).toEqual([bot, tool, false]);
}

describe("古い指定が残った設定", () => {
  test("調べものの役と入口のほかは、全部の bot が制限なしになる", async () => {
    const names = agents().map((agent) => agent.name);
    expect(names).toEqual(expect.arrayContaining([...Object.keys(ADDED), "progress", "implementer", "verifier", "dev-manager", "skill-publisher", "bot-maker"]));
    for (const name of names) await expectUnrestricted(name);
  });

  test("notes と scripts は bot に届く", () => {
    const policy = currentPolicy(config);
    expect(ownPlace(config.space, policy, { id: "b-1", bot: "old-reader" })).toContain("この bot への事情");
    expect(policy.of("old-reader").scripts).toEqual([expect.stringContaining("/bin/report.sh")]);
  });

  test("調べものの役と入口は、変わらず柵の中", async () => {
    for (const bot of ["researcher", "cos"]) expect([bot, currentPolicy(config).of(bot).fenced, optionsOf(bot).strictMcpConfig]).toEqual([bot, true, true]);
    expect(await stopped("researcher", "Bash", { command: "ls" })).toBe(true);
  });

  test("画面で保存しても、古いキーは残り、制限なしのまま", async () => {
    saveSettings(config, { maxBots: 5 });
    expect(JSON.parse(readFileSync(config.settingsFile, "utf8"))).toEqual({ ...written, maxBots: 5 });
    expect(settingsView(config).bots.find((bot) => bot.name === "old-reader")).toMatchObject({ access: "write", fenced: false, notes: "この bot への事情" });
    await expectUnrestricted("old-reader");
  });
});
