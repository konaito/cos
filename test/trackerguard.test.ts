import { describe, expect, test } from "bun:test";
import type { RepoFacts, World } from "../src/server/authority.ts";
import { Claims, type ClaimResult } from "../src/server/claims.ts";
import { assignsByHand, guardTracker } from "../src/server/trackerguard.ts";

import { github, policy, tracker } from "./support.ts";

const TRACKER = "bun ~/tracker/scripts/tracker.ts";
const REPOS: Record<string, RepoFacts["visibility"]> = { "alice/closed": "PRIVATE", "alice/open": "PUBLIC", "alice/cos-app": "PRIVATE" };
const world = {
  github,
  repo: async (repo: string) => {
    if (repo === "alice/broken") throw new Error("gh が落ちた");
    const visibility = REPOS[repo];
    return visibility && { nameWithOwner: repo, visibility, isFork: false, defaultBranch: "main" };
  },
} as unknown as World;

async function run(bot: string | undefined, command: string, reply: ClaimResult = { code: 0, text: "取った 'x'" }) {
  const calls: string[][] = [];
  const claims = new Claims("cos:c:t", async (args) => (calls.push(args), reply), () => {});
  const input = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command, timeout: 5 }, agent_type: bot, cwd: "/", session_id: "s", transcript_path: "" };
  const result = (await guardTracker(policy, tracker, claims, world)(input as never, undefined, { signal: new AbortController().signal })) as {
    hookSpecificOutput?: { permissionDecision: string; permissionDecisionReason?: string; updatedInput?: { command: string; timeout: number } };
  };
  return { calls, out: result.hookSpecificOutput };
}

describe("通るコマンド", () => {
  test.each([
    ["implementer", `${TRACKER} note alice/closed#3 '着手した'`],
    ["implementer", `${TRACKER} note alice/open#3 '着手した'`],
    ["implementer", `${TRACKER} links alice/closed#3 | head -5`],
    ["verifier", `${TRACKER} find alice/closed`],
    ["dev-manager", `${TRACKER} links alice/closed#3`],
    ["progress", `${TRACKER} find alice/closed`],
    ["researcher", "cat ~/tracker/scripts/tracker.ts"],
    ["implementer", "git commit -m 'bun scripts/tracker.ts claim の説明'"],
    ["implementer", "grep -n claim scripts/tracker.ts && bun test"],
    ["implementer", "bun test test/tracker.test.ts"],
    ["implementer", "gh pr edit 3 -R alice/closed --add-assignee alice"],
  ])("%s: %s", async (bot, command) => {
    const { out, calls } = await run(bot, command);
    expect(out).toBeUndefined();
    expect(calls).toEqual([]);
  });
});

describe("止まるコマンド", () => {
  test.each([
    ["implementer", `${TRACKER} release --session x`],
    ["implementer", `${TRACKER} release alice/closed#3 --session x`],
    ["implementer", `${TRACKER} new --title x`],
    ["implementer", `${TRACKER} settle alice/closed#3 done x`],
    ["implementer", `${TRACKER} report alice/closed#3 x`],
    ["implementer", `${TRACKER} pr alice/closed#3 alice/closed#4`],
    ["implementer", `${TRACKER} context`],
    ["implementer", TRACKER],
    ["implementer", `${TRACKER} claim 3`],
    ["implementer", `${TRACKER} claim alice/closed#3 --session mine`],
    ["implementer", `${TRACKER} claim alice/closed#3 && echo ok`],
    ["implementer", `${TRACKER} claim alice/closed#3; ${TRACKER} claim alice/closed#4`],
    ["implementer", `${TRACKER} claim someone/lib#3`],
    ["implementer", `${TRACKER} claim alice/none#3`],
    ["implementer", `${TRACKER} claim alice/broken#3`],
    ["implementer", "cd ~/tracker && bun scripts/tracker.ts claim alice/closed#3"],
    ["implementer", "bun ~/tracker/scripts/tracker claim alice/closed#3"],
    ["implementer", "bun ~/tracker/scripts/old.ts claim alice/closed#3"],
    ["implementer", "L=~/tracker/scripts/tracker.ts; bun $L claim alice/closed#3"],
    ["implementer", `bash -c "${TRACKER} release --session x"`],
    ["implementer", `env GT_STATE_DIR=/tmp/x ${TRACKER} claim alice/closed#3`],
    ["implementer", `${TRACKER} note alice/closed#3`],
    ["implementer", `${TRACKER} note alice/closed#3 --body-file /tmp/x`],
    ["implementer", `${TRACKER} note alice/open#3 'alice/closed#9 と同じ'`],
    ["implementer", `${TRACKER} note alice/open#3 'a@private.example に送る'`],
    ["implementer", "gh issue edit 3 -R alice/closed --add-assignee alice"],
    ["implementer", "gh issue edit 3 -R alice/closed --remove-assignee alice"],
    ["implementer", "gh issue create -R alice/closed --title x --body y --assignee=alice"],
    ["verifier", `${TRACKER} claim alice/closed#3`],
    ["verifier", `${TRACKER} note alice/closed#3 x`],
    ["dev-manager", `${TRACKER} claim alice/closed#3`],
    ["dev-manager", `${TRACKER} release --session x`],
    ["progress", `${TRACKER} note alice/closed#3 x`],
    ["researcher", `${TRACKER} links alice/closed#3`],
    ["skill-publisher", `${TRACKER} claim alice/closed#3`],
    [undefined, `${TRACKER} links alice/closed#3`],
  ])("%s: %s", async (bot, command) => {
    const { out, calls } = await run(bot, command);
    expect(out?.permissionDecision).toBe("deny");
    expect(calls).toEqual([]);
  });
});

describe("claim", () => {
  const claim = `${TRACKER} claim alice/closed#3`;

  test("サーバーが取り、bot のコマンドは返事を表示するだけの物に替える", async () => {
    const { out, calls } = await run("implementer", claim);
    expect(calls).toEqual([["claim", "alice/closed#3", "--session", "cos:c:t:closed-3"]]);
    expect(out?.permissionDecision).toBe("allow");
    expect(out?.updatedInput?.timeout).toBe(5);
    const shown = Bun.spawnSync(["zsh", "-c", out!.updatedInput!.command]).stdout.toString();
    expect(shown).toBe("取った 'x'\n");
  });

  test("alice/cos-app の担当も取る", async () => {
    const { out, calls } = await run("implementer", `${TRACKER} claim alice/cos-app#3`);
    expect(calls).toEqual([["claim", "alice/cos-app#3", "--session", "cos:c:t:cos-app-3"]]);
    expect(out?.permissionDecision).toBe("allow");
  });

  test("担当がいれば止めて、触らずに返すように伝える", async () => {
    const { out } = await run("implementer", claim, { code: 2, text: "既に担当がいる" });
    expect(out?.permissionDecision).toBe("deny");
    expect(out?.permissionDecisionReason).toContain("触らず");
  });

  test("取れたか分からないときは着手させない", async () => {
    const { out } = await run("implementer", claim, { code: 1, text: "gh が落ちた" });
    expect(out?.permissionDecision).toBe("deny");
  });
});

test("gh での担当の付け外しは issue だけを見る", () => {
  expect(assignsByHand("gh issue create -R alice/x --title '--assignee の説明' --body y")).toBe(false);
  expect(assignsByHand("gh issue create -R alice/x -a alice")).toBe(true);
});

test("台帳の設定が無ければ、口を出さない", async () => {
  const input = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: `${TRACKER} claim alice/closed#3` }, agent_type: "implementer", cwd: "/" };
  expect(await guardTracker(policy, undefined, undefined, world)(input as never, undefined, { signal: new AbortController().signal })).toEqual({});
});
