import { sessionOptions } from "../../src/server/claude.ts";
import { loadConfig } from "../../src/server/config.ts";
import { join } from "node:path";

// 1通に付く hook の全部に、bot の Bash を1回通す。PATH の先頭には、試験が置いた偽の gh がある。
type Output = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: { command: string } } };
const [root, agent_type, command, verdict] = process.argv.slice(2) as [string, string, string, string?];
if (Bun.which("gh") !== join(root, "bin", "gh")) throw new Error("偽の gh が先頭に無い");

const config = loadConfig({ home: join(root, "home"), space: join(root, "home", "space") });
const hooks = sessionOptions(config, "/bin/false").hooks!;
const signal = { signal: new AbortController().signal };
if (verdict) {
  const stop = { hook_event_name: "SubagentStop", agent_type: "verifier", last_assistant_message: verdict };
  for (const group of hooks.SubagentStop ?? []) for (const hook of group.hooks) await hook(stop as never, undefined, signal);
}

let run = command;
let denied: string | undefined;
for (const group of hooks.PreToolUse ?? []) {
  if (group.matcher && !new RegExp(`^(${group.matcher})$`).test("Bash")) continue;
  for (const hook of group.hooks) {
    const input = { hook_event_name: "PreToolUse", session_id: "s", transcript_path: "", cwd: root, agent_id: "a", agent_type, tool_name: "Bash", tool_input: { command }, tool_use_id: "t" };
    const out = ((await hook(input as never, "t", signal)) as Output).hookSpecificOutput;
    if (out?.permissionDecision === "deny") denied ??= out.permissionDecisionReason;
    if (out?.updatedInput) run = out.updatedInput.command;
  }
}
const seen = denied === undefined ? Bun.spawnSync(["bash", "-c", run]).stdout.toString() : "";
console.log(JSON.stringify({ denied, seen }));
