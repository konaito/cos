import { expect, test } from "bun:test";
import { assignWorkDir, botContract } from "../src/server/contract.ts";
import { defaults, github, policyOf, tracker } from "./support.ts";

const facts = { space: "/s", projectsDir: "/p", github, tracker };
const rules = policyOf(defaults, { progress: { notes: "索引は /p/index.json" } });

test("作業の置き場の決まりは、定義に置き場が書いてある bot では定義を優先する", () => {
  const placement = botContract(facts).split("\n").find((line) => line.includes("/s/work/"));
  expect(placement).toContain("定義に置き場が書いてあれば");
});

test("担当の見分け方は、1通の ID があるときだけ載せる", () => {
  expect(botContract(facts, "cos:c-1:t1")).toContain("cos:c-1:t1 で始まる");
  expect(botContract(facts)).not.toContain("担当:");
});

async function placeFor(agentType: string, agentId: string): Promise<string> {
  const input = { hook_event_name: "SubagentStart", agent_type: agentType, agent_id: agentId } as Parameters<ReturnType<typeof assignWorkDir>>[0];
  const output = await assignWorkDir("/s", rules)(input, undefined, { signal: new AbortController().signal });
  return (output as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
}

test("同じ名前の bot でも、呼び出しごとに別の作業の置き場を渡す", async () => {
  expect(await placeFor("implementer", "a1")).toContain("/s/work/implementer/a1/");
  expect(await placeFor("implementer", "b2")).toContain("/s/work/implementer/b2/");
});

test("設定にある追記は、その bot にだけ渡す", async () => {
  expect(await placeFor("progress", "a1")).toContain("索引は /p/index.json");
  expect(await placeFor("implementer", "a1")).not.toContain("索引");
});

test("持ち主の値が設定に無ければ、GitHub に書けないことを伝える", () => {
  const text = botContract({ space: "/s", projectsDir: "/p", github: { trusted: [], ownRepos: [], privatePatterns: [] } });
  expect(text).toContain("設定に無い");
  expect(text).not.toContain("台帳");
});
