import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAgents } from "../src/server/agents.ts";
import { callableBots, delegationViolation, denyOffListDelegation } from "../src/server/delegation.ts";
import { sessionEnv } from "../src/server/env.ts";
import { defaults as production, define as defineBot, local, policy, policyOf } from "./support.ts";

const DEV_WORKERS = new Set(["implementer", "verifier"]);
const define = (name: string, tools: string, access = "manage") => defineBot(name, `tools: ${tools}\ncos-access: ${access}`);
const cos = { agentType: "cos" };
const sub = (agentType: string) => ({ agentId: "a1", agentType });

describe("Agent(名前) の一覧の読み方", () => {
  test("括弧の中のカンマで、道具の並びを割らない", () => {
    const agent = define("m", "Agent(a, b), Bash, Read");
    expect(agent.tools).toEqual(["Agent(a, b)", "Bash", "Read"]);
    expect(callableBots(agent)).toEqual(["a", "b"]);
  });
  test("括弧の無い Agent は、一覧が無いとして扱う", () => expect(callableBots(define("m", "Agent, Read"))).toBeUndefined());
});

describe("本番の定義で、誰が誰を呼べるか", () => {
  const verdict = (caller: { agentId?: string; agentType?: string }, target: string) => delegationViolation(caller, target, policy);

  for (const target of ["progress", "researcher", "skill-publisher", "dev-manager"]) {
    test(`CoS は ${target} を呼べる`, () => expect(verdict(cos, target)).toBeUndefined());
  }
  for (const worker of DEV_WORKERS.keys()) {
    test(`CoS は ${worker} を直接呼べない`, () => expect(verdict(cos, worker)).toContain("dev-manager の下で働く"));
    test(`dev-manager は ${worker} を呼べる`, () => expect(verdict(sub("dev-manager"), worker)).toBeUndefined());
  }
  test("dev-manager は、一覧の外と自分自身を呼べない", () => {
    for (const target of ["researcher", "progress", "dev-manager", "cos"]) expect(verdict(sub("dev-manager"), target)).toBeString();
  });
  test("ワーカーと助言役は、誰も呼べない", () => {
    for (const name of [...DEV_WORKERS.keys(), "progress", "researcher", "skill-publisher"]) {
      expect(verdict(sub(name), "verifier")).toContain("権限が無い");
      expect(production.find((agent) => agent.name === name)!.tools!.some((tool) => tool.startsWith("Agent"))).toBe(false);
    }
  });
  test("一覧にある名前は、全部定義がある", () => {
    const names = new Set(production.filter((agent) => agent.loadable).map((agent) => agent.name));
    for (const agent of production) for (const name of callableBots(agent) ?? []) expect(names.has(name)).toBe(true);
  });
  test("階層は、CoS の下に2段まで", () => {
    expect(sessionEnv({}).CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH).toBe("2");
  });
});

describe("分からないときは止める", () => {
  test("呼び元の agent_type が無い", () => {
    expect(delegationViolation({}, "progress", policy)).toContain("呼び元");
    expect(delegationViolation({ agentId: "a1" }, "implementer", policy)).toContain("呼び元");
  });
  test("呼び元の定義が無い", () => expect(delegationViolation(sub("ghost"), "implementer", policy)).toContain("定義が読めない"));
  test("呼び元の定義に一覧が無い", () => {
    expect(delegationViolation(sub("m"), "a", policyOf([define("m", "Agent, Read"), define("a", "Read")]))).toContain("権限が無い");
  });
  test("subagent が cos を名乗っても、入口としては扱わない", () => expect(delegationViolation(sub("cos"), "progress", policy)).toBeString());
  test("呼ぶ相手が書かれていない", () => expect(delegationViolation(cos, "", policy)).toBeString());

  const viaHook = async (rules: typeof policy, caller: object, tool_input: unknown) =>
    ((await denyOffListDelegation(rules)(
      { hook_event_name: "PreToolUse", session_id: "s", transcript_path: "", cwd: "/tmp", tool_name: "Agent", tool_input, tool_use_id: "t", ...caller } as never,
      "t",
      { signal: new AbortController().signal },
    )) as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision;

  test("追加の定義に Agent(...) と書いても、ほかの bot を呼べず、CoS から隠せない", () => {
    const rules = policyOf([...production, local("sly", "tools: Agent(researcher), Read")], { sly: { access: "write" } });
    expect(delegationViolation(sub("sly"), "researcher", rules)).toContain("権限が無い");
    expect(delegationViolation(cos, "researcher", rules)).toBeUndefined();
  });

  test("定義の置き場が無いか、空", async () => {
    const empty = mkdtempSync(join(tmpdir(), "cos-empty-"));
      for (const dir of [join(empty, "none"), empty]) expect(await viaHook(policyOf(readAgents(dir)), { agent_type: "cos" }, { subagent_type: "progress" })).toBe("deny");
  });
  test("hook は本番の定義を読んで、通すものは通す", async () => {
    expect(await viaHook(policy, { agent_type: "cos" }, { subagent_type: "dev-manager" })).toBeUndefined();
    expect(await viaHook(policy, { agent_type: "cos" }, { subagent_type: "implementer" })).toBe("deny");
    expect(await viaHook(policy, { agent_type: "dev-manager", agent_id: "a1" }, { subagent_type: "implementer" })).toBeUndefined();
    expect(await viaHook(policy, { agent_type: "implementer", agent_id: "a1" }, { subagent_type: "verifier" })).toBe("deny");
    expect(await viaHook(policy, { agent_id: "a1" }, { subagent_type: "verifier" })).toBe("deny");
  });
});
