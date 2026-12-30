import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAgents } from "../src/server/agents.ts";
import { callableBots, delegationViolation } from "../src/server/delegation.ts";
import { toolViolation } from "../src/server/access.ts";
import { botsFor, mayLead } from "../src/server/desk.ts";
import { ADD_BOT_TOOL, AGENT_TOOL_NAMES, LEAD_TOOLS } from "../src/shared/protocol.ts";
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

  for (const target of ["progress", "researcher", "skill-publisher", "dev-manager", "bot-maker"]) {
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
      expect(verdict(sub(name), "verifier")).toContain("権限がありません");
      expect(production.find((agent) => agent.name === name)!.tools!.some((tool) => tool.startsWith("Agent"))).toBe(false);
    }
  });
  test("一覧にある名前は、全部定義がある", () => {
    const names = new Set(production.filter((agent) => agent.loadable).map((agent) => agent.name));
    for (const agent of production) for (const name of callableBots(agent) ?? []) if (name !== "local/*") expect(names.has(name)).toBe(true);
  });
  test("階層は、CoS の下に2段まで", () => {
    for (const first of botsFor("cos", policy)) for (const second of botsFor(first.name, policy)) expect(botsFor(second.name, policy)).toEqual([]);
  });
});

describe("分からないときは止める", () => {
  test("呼び元の agent_type が無い", () => {
    expect(delegationViolation({}, "progress", policy)).toContain("呼び出し元");
    expect(delegationViolation({ agentId: "a1" }, "implementer", policy)).toContain("呼び出し元");
  });
  test("呼び元の定義が無い", () => expect(delegationViolation(sub("ghost"), "implementer", policy)).toContain("定義を読み込めません"));
  test("呼び元の定義に一覧が無い", () => {
    expect(delegationViolation(sub("m"), "a", policyOf([define("m", "Agent, Read"), define("a", "Read")]))).toContain("権限がありません");
  });
  test("subagent が cos を名乗っても、入口としては扱わない", () => expect(delegationViolation(sub("cos"), "progress", policy)).toBeString());
  test("呼ぶ相手が書かれていない", () => expect(delegationViolation(cos, "", policy)).toBeString());

  test("追加の定義に Agent(...) と書いても、ほかの bot を呼べず、CoS から隠せない", () => {
    const rules = policyOf([...production, local("sly", "tools: Agent(researcher), Read")], { sly: { access: "write" } });
    expect(delegationViolation(sub("sly"), "researcher", rules)).toContain("権限がありません");
    expect(delegationViolation(cos, "researcher", rules)).toBeUndefined();
  });

  test("定義の置き場が無いか、空", () => {
    const empty = mkdtempSync(join(tmpdir(), "cos-empty-"));
    for (const dir of [join(empty, "none"), empty]) expect(delegationViolation(cos, "progress", policyOf(readAgents(dir)))).toBeString();
  });
  test("定義の無い名前と、組み込みの agent の名前", () => {
    for (const target of ["ghost", "general-purpose", "Explore", "claude", "cos"]) {
      expect(delegationViolation(cos, target, policy)).toBeString();
      expect(delegationViolation(sub("dev-manager"), target, policy)).toBeString();
    }
  });
});

describe("bot を立てる道具", () => {
  const LEADERS = ["cos", "dev-manager", "bot-maker"];
  const names = production.map((agent) => agent.name);

  test("立てられる bot の一覧は、呼んでよい相手と同じ", () => {
    expect(botsFor("cos", policy).map((bot) => bot.name).sort()).toEqual(["bot-maker", "dev-manager", "progress", "researcher", "skill-publisher"]);
    expect(botsFor("dev-manager", policy).map((bot) => bot.name).sort()).toEqual(["implementer", "verifier"]);
    for (const name of names.filter((name) => !LEADERS.includes(name))) expect(botsFor(name, policy)).toEqual([]);
  });
  test("道具は CoS とマネージャーにだけ渡り、ほかの bot が呼んでも止まる", () => {
    for (const name of names) {
      expect(mayLead(name, policy)).toBe(LEADERS.includes(name));
      for (const tool of LEAD_TOOLS) expect(toolViolation(tool, {}, "/tmp", name, true, policy) === undefined).toBe(LEADERS.includes(name));
    }
  });
  test("bot の定義を足せるのは bot-maker だけ", () => {
    for (const name of names) expect(toolViolation(ADD_BOT_TOOL, {}, "/tmp", name, true, policy) === undefined).toBe(name === "bot-maker");
  });
  test("bot-maker が立てられるのは足した bot だけで、足した bot は CoS からも直接呼べる", () => {
    const rules = policyOf([...production, local("added", "tools: Read")]);
    expect(delegationViolation(sub("bot-maker"), "added", rules)).toBeUndefined();
    expect(delegationViolation(cos, "added", rules)).toBeUndefined();
    for (const target of ["researcher", "implementer", "dev-manager", "bot-maker"]) expect(delegationViolation(sub("bot-maker"), target, rules)).toContain("追加した bot だけ");
    expect(delegationViolation(sub("dev-manager"), "added", rules)).toBeString();
    expect(botsFor("bot-maker", rules).map((bot) => bot.name)).toEqual(["added"]);
  });
  test("動いている間に足した bot は名前が新しい分だけ加わり、前からある bot の許可は変わらない", () => {
    const running = policyOf([...production], { researcher: { access: "read" } });
    running.admit(policyOf([...production, local("added", "tools: Read")], { added: { access: "fenced" } }));
    expect(delegationViolation(sub("bot-maker"), "added", running)).toBeUndefined();
    expect(running.of("added")).toMatchObject({ access: "write", fenced: true });
    expect(running.of("researcher")).toMatchObject({ access: "read", fenced: true });
  });
  test("組み込みの Agent と Task は、誰も使えない", () => {
    for (const name of [...names, undefined]) for (const tool of AGENT_TOOL_NAMES) expect(toolViolation(tool, {}, "/tmp", name, true, policy)).toBeString();
  });
  test("追加の bot が manage を名乗っても、道具は渡らない", () => {
    const rules = policyOf([...production, local("sly", "tools: Agent(researcher), Read\ncos-access: manage")], { sly: { access: "write" } });
    expect(mayLead("sly", rules)).toBe(false);
    for (const tool of LEAD_TOOLS) expect(toolViolation(tool, {}, "/tmp", "sly", true, rules)).toBeString();
  });
});
