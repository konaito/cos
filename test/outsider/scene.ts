import { currentPolicy, sessionOptions } from "../../src/server/claude.ts";
import { loadConfig } from "../../src/server/config.ts";
import { CHECK, installConfine } from "../../src/server/confine.ts";
import { floorOf } from "../../src/server/floor.ts";
import { join } from "node:path";

// 1通に付く hook の全部に、bot の Bash を1回通す。PATH の先頭には、試験が置いた偽の gh がある。
type Output = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: { command: string } } };
const [root, agent_type, command, verdict] = process.argv.slice(2) as [string, string, string, string?];
if (Bun.which("gh") !== join(root, "bin", "gh")) throw new Error("偽の gh が先頭に無い");

const config = loadConfig({ home: join(root, "home"), space: join(root, "home", "space") });
installConfine(config.home);
const options = sessionOptions(config, "/bin/false", { bot: agent_type, id: "a", policy: currentPolicy(config) });
const hooks = options.hooks!;
// Claude Code が始まりの hook を包みに通すのと同じに流す。
const prefix = options.env?.CLAUDE_CODE_SHELL_PREFIX;
if (prefix && Bun.spawnSync([prefix, CHECK], { env: options.env }).exitCode !== 0) throw new Error("包みの確かめを流せない");
const signal = { signal: new AbortController().signal };
if (verdict) floorOf(config).approvals.record(verdict);

let run = command;
let denied: string | undefined;
for (const group of hooks.PreToolUse ?? []) {
  if (group.matcher && !new RegExp(`^(${group.matcher})$`).test("Bash")) continue;
  for (const hook of group.hooks) {
    const input = { hook_event_name: "PreToolUse", session_id: "s", transcript_path: "", cwd: root, agent_type, tool_name: "Bash", tool_input: { command }, tool_use_id: "t" };
    const out = ((await hook(input as never, "t", signal)) as Output).hookSpecificOutput;
    if (out?.permissionDecision === "deny") denied ??= out.permissionDecisionReason;
    if (out?.updatedInput) run = out.updatedInput.command;
  }
}
const seen = denied === undefined ? Bun.spawnSync(["bash", "-c", run]).stdout.toString() : "";
console.log(JSON.stringify({ denied, seen }));
