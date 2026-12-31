import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { denyUpdateAccess } from "../src/server/updateguard.ts";
import { signal, type HookOutput } from "./support.ts";

const HOME = "/tmp/cos-home";
const hook = denyUpdateAccess(HOME);
const denied = async (tool_name: string, tool_input: object) => {
  const out = (await hook({ hook_event_name: "PreToolUse", tool_name, tool_input, cwd: join(HOME, "space") } as never, undefined, signal)) as HookOutput;
  return out.hookSpecificOutput?.permissionDecision === "deny";
};

describe("更新の指示と状態は bot に触らせない", () => {
  test.each([
    "bun run updater approve abc1234",
    "cd /r && bun run updater status",
    "script -q /dev/null bun run updater approve abc1234",
    "bun /r/scripts/update/cli.ts tick",
    "cd /r/scripts/update && bun cli.ts tick",
    "/r/scripts/update/cli.ts tick",
    "bash -c 'bun run updater approve abc1234'",
    "echo x > /tmp/cos-home/update/approval.json",
    "F=control.json; cat ../update/$F",
    "cd /tmp/cos-home; cd update && echo x > approval.json",
    "cd /tmp/cos-home && cd update; rm state.json",
    "(cd /tmp); cd ../update && echo x > approval.json",
    "pushd /tmp/cos-home/UPDATE && ls",
    "cd /r/scripts && bun update/cli.ts tick",
    "bun ./scripts//update/cli.ts tick",
    "cd /r; cd scripts && script -q /dev/null bun update/cli.ts approve abc1234",
    "cd /r/scripts && script -q /dev/null ./update/cli.ts approve abc1234",
    "cd /r/scripts && ./update/cli.ts tick",
    "bun --cwd /r/scripts update/cli.ts tick",
    "bun --cwd=/r/scripts update/cli.ts tick",
    "env -C /r/scripts bun update/cli.ts tick",
    "bun /r/Scripts/Update/cli.ts tick",
    "npm run updater approve abc1234",
  ])("止める: %s", async (command) => {
    expect(await denied("Bash", { command })).toBe(true);
  });

  test.each(["bun test test/update.test.ts", "git add scripts/update/cli.ts", "cat /r/scripts/update/policy.ts", "bun update", "rg updater src", "cd /r && bun test", "cd /r/scripts && bun service/cli.ts status", "cd /r && git add scripts/update/cli.ts"])("通す: %s", async (command) => {
    expect(await denied("Bash", { command })).toBe(false);
  });

  test("ファイルの道具も止める", async () => {
    expect(await denied("Write", { file_path: join(HOME, "update", "approval.json") })).toBe(true);
    expect(await denied("Edit", { file_path: "../update/state.json" })).toBe(true);
    expect(await denied("Read", { file_path: "../update/state.json" })).toBe(false);
    expect(await denied("Read", { file_path: "/r/scripts/update/cli.ts" })).toBe(false);
  });
});
