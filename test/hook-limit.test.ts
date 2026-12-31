import { describe, expect, test } from "bun:test";
import { withholdOutsiders } from "../src/server/trust.ts";
import { realWorld, run } from "../src/server/world.ts";
import { github, signal, type HookOutput } from "./support.ts";

const EXCEEDED = "GraphQL: API rate limit already exceeded for user ID 1.";
const RESET = 1_800_000_000;
const clock = new Date(RESET * 1000).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
const headers = (remaining: number) => `HTTP/2.0 200 OK\nX-Ratelimit-Remaining: ${remaining}\r\nX-Ratelimit-Reset: ${RESET}\r\n\r\n{}`;

type Answer = { code: number; out: string; err: string };
const ok = (out: string): Answer => ({ code: 0, out, err: "" });
const failed = (err: string): Answer => ({ code: 1, out: "", err });

function hooked(answer: (cmd: string[]) => Answer) {
  const calls: string[][] = [];
  const exec: typeof run = async (cmd) => (calls.push(cmd), answer(cmd));
  const hook = withholdOutsiders(realWorld({ github, projectsDir: "/w" }, exec));
  const rule = async (command: string) => {
    const output = (await hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: "/w" } as never, "t", signal)) as HookOutput;
    return output.hookSpecificOutput;
  };
  return { rule, calls };
}

const probing = (cmd: string[]) => cmd[2] === "graphql";
const READS = ["gh issue view 1 -R alice/demo", "gh pr view 1 -R alice/demo", "gh issue list -R alice/demo", "gh pr list -R alice/demo"];

describe("GitHub の上限と確認不能", () => {
  test.each(READS)("上限を超えたら通さず、解ける時刻を伝える: %s", async (command) => {
    const { rule } = hooked((cmd) => (probing(cmd) ? { code: 1, out: headers(0), err: "" } : failed(EXCEEDED)));
    const output = await rule(command);
    expect(output?.permissionDecision).toBe("deny");
    expect(output?.permissionDecisionReason).toContain(`${clock}に解ける`);
  });

  test.each([
    ["時刻の読み取りも失敗する", (): Answer => failed("HTTP 502")],
    ["残りのある数え方しか返らない", (): Answer => ok(headers(3000))],
    ["時刻の読み取りが投げる", (): Answer => {
      throw new Error("spawn に失敗");
    }],
  ])("%sときも通さない", async (_, probe) => {
    const { rule } = hooked((cmd) => (probing(cmd) ? probe() : failed(EXCEEDED)));
    for (const command of READS) {
      const output = await rule(command);
      expect(output?.permissionDecision).toBe("deny");
      expect(output?.permissionDecisionReason).toContain("解ける時刻は読めない");
    }
  });

  test("使い切った方の数え方が返るまで読み直して、時刻を伝える", async () => {
    let probes = 0;
    const { rule } = hooked((cmd) => (probing(cmd) ? ok(headers(++probes < 3 ? 3000 : 0)) : failed(EXCEEDED)));
    expect((await rule(READS[0]!))?.permissionDecisionReason).toContain(`${clock}に解ける`);
    expect(probes).toBe(3);
  });

  test("上限でない失敗は、通さず、上限の確認もしない", async () => {
    const { rule, calls } = hooked(() => failed("HTTP 502"));
    expect((await rule(READS[0]!))?.permissionDecision).toBe("deny");
    expect(calls.some(probing)).toBe(false);
  });

  test("前に通した読み取りを使い回さず、後から持ち主でない人の文が増えたら止まる", async () => {
    const authors = [{ author: { login: "alice" } }];
    const { rule, calls } = hooked(() => ok(JSON.stringify(authors)));
    expect(await rule("gh issue list -R alice/demo")).toBeUndefined();
    authors.push({ author: { login: "mallory" } });
    expect((await rule("gh issue list -R alice/demo"))?.permissionDecision).toBe("deny");
    expect(calls).toHaveLength(2);
  });
});
