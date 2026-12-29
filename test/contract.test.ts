import { expect, test } from "bun:test";
import { botContract, ownPlace } from "../src/server/contract.ts";
import { defaults, github, policyOf, tracker } from "./support.ts";

const facts = { space: "/s", projectsDir: "/p", github, tracker };
const rules = policyOf(defaults, { progress: { notes: "索引は /p/index.json" } });

test("作業の置き場の決まりは、定義に置き場が書いてある bot では定義を優先する", () => {
  const placement = botContract(facts).split("\n").find((line) => line.includes("/s/work/"));
  expect(placement).toContain("定義に置き場が書いてあれば");
});

test("担当の見分け方は、ID があるときだけ載せる", () => {
  expect(botContract(facts, "cos:c-1:t1")).toContain("cos:c-1:t1 で始まる");
  expect(botContract(facts)).not.toContain("担当:");
});

const placeFor = (bot: string, id: string) => ownPlace("/s", rules, { id, bot });

test("同じ名前の bot でも、呼び出しごとに別の作業の置き場を渡す", () => {
  expect(placeFor("implementer", "a1")).toContain("/s/work/implementer/a1/");
  expect(placeFor("implementer", "b2")).toContain("/s/work/implementer/b2/");
});

test("設定にある追記は、その bot にだけ渡す", () => {
  expect(placeFor("progress", "a1")).toContain("索引は /p/index.json");
  expect(placeFor("implementer", "a1")).not.toContain("索引");
});

test("定義の指示が薄い bot にも、役割の説明を渡す", () => {
  const described = rules.agents.find((agent) => agent.name === "researcher")!;
  expect(placeFor("researcher", "a1")).toContain(`あなたの役割（定義の説明）: ${described.description}`);
});

test("役割の守り方は、担当の台帳や GitHub の設定が無くても載る", () => {
  const text = botContract({ space: "/s", projectsDir: "/p", github: { trusted: [], ownRepos: [], privatePatterns: [] } });
  expect(text).toContain("## 役割の守り方");
  expect(text).toContain("役割の外の仕事は、できる権限と道具があってもやらない");
});

test("持ち主の値が設定に無ければ、GitHub に書けないことを伝える", () => {
  const text = botContract({ space: "/s", projectsDir: "/p", github: { trusted: [], ownRepos: [], privatePatterns: [] } });
  expect(text).toContain("設定に無い");
  expect(text).not.toContain("台帳");
});
