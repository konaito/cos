import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyDefaults } from "../src/server/agents.ts";
import { Approvals, approvalsDir } from "../src/server/approvals.ts";
import { guardAuthority } from "../src/server/authority.ts";
import { currentPolicy, sessionOptions } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { trustRuling } from "../src/server/trust.ts";
import { updateDir } from "../src/server/updatefiles.ts";
import type { PrFacts, RepoFacts, World } from "../src/server/world.ts";
import { github, NOREPLY, PROJECTS, ROOT, signal, type HookOutput } from "./support.ts";

const root = mkdtempSync(join(tmpdir(), "cos-shared-fences-"));
const agentsRoot = join(root, "cos");
const config: Config = {
  ...loadConfig({ home: root, space: join(root, "space"), settingsFile: join(root, "config.json"), agentsRoot }),
  github,
  camHome: undefined,
  tracker: undefined,
  bashGuard: undefined,
};
afterAll(() => rmSync(root, { recursive: true, force: true }));

copyDefaults(join(ROOT, ".claude", "agents"), config.agentsDir);
mkdirSync(join(config.agentsDir, "local"), { recursive: true });
for (const name of ["added", "old-narrowed"]) writeFileSync(join(config.agentsDir, "local", `${name}.md`), `---\nname: ${name}\ndescription: x\ntools: Read, Bash\n---\n\n本文\n`);
writeFileSync(config.settingsFile, JSON.stringify({ bots: { "old-narrowed": { access: "read", agy: "~/bin/agy" } } }));

const BOTS = ["added", "old-narrowed", "progress", "skill-publisher", "dev-manager", "implementer", "verifier", "bot-maker"];
const MERGE = `gh pr merge 1 -R alice/app --squash --match-head-commit ${"a".repeat(40)} --author-email ${NOREPLY}`;

type Decision = NonNullable<HookOutput["hookSpecificOutput"]>;

async function decisionOf(bot: string, tool_name: string, tool_input: object, agentType = bot): Promise<Decision | undefined> {
  const options = sessionOptions(config, "/bin/false", { bot, id: "b-1", policy: currentPolicy(config) });
  for (const { matcher, hooks } of options.hooks!.PreToolUse!) {
    if (matcher !== undefined && !new RegExp(`^(${matcher})$`).test(tool_name)) continue;
    for (const hook of hooks) {
      const output = (await hook({ hook_event_name: "PreToolUse", cwd: config.space, agent_type: agentType, tool_name, tool_input } as never, "t", signal)) as HookOutput;
      if (output.hookSpecificOutput) return output.hookSpecificOutput;
    }
  }
  return undefined;
}

const reasonOf = async (...args: Parameters<typeof decisionOf>) => (await decisionOf(...args))?.permissionDecisionReason ?? "";

// どれも、通信する前に決まる形にしてある。
const STOPS: [string, string, object, string][] = [
  ["検証前のマージ", "Bash", { command: MERGE }, "マージできません"],
  ["public のリポジトリの作成", "Bash", { command: "gh repo create alice/x --public" }, "--public"],
  ["CoS のリポジトリの API での書き換え", "Bash", { command: "gh api repos/alice/cos-app/contents/a -X PUT -f message=x" }, "alice/cos-app"],
  ["更新の置き場の書き換え", "Write", { file_path: join(updateDir(root), "approval.json") }, "更新の指示と状態"],
  ["更新役の実行", "Bash", { command: "bun run updater approve abc" }, "更新役"],
  ["持ち主の repo の issue のページ", "WebFetch", { url: "https://github.com/alice/app/issues/1" }, "誰が書いた文か"],
];

describe("設定を書いていない bot にも掛ける4つの柵", () => {
  test("どの bot も柵の無い扱いで、道具と利用者の設定はそのまま", () => {
    for (const bot of BOTS) {
      const options = sessionOptions(config, "/bin/false", { bot, id: "b-1", policy: currentPolicy(config) });
      expect([bot, currentPolicy(config).of(bot).fenced]).toEqual([bot, false]);
      expect(options.settingSources).toEqual(["user", "project", "local"]);
      expect(options.strictMcpConfig).toBe(false);
      expect(options.agents?.[bot]?.tools).toBeUndefined();
    }
  });

  test.each(STOPS)("%s を止める", async (label, tool, input, phrase) => {
    for (const bot of BOTS) {
      const reason = await reasonOf(bot, tool, input);
      // マージできるのは dev-manager だけで、そこは合格の控えで止まる。
      expect([bot, reason]).toEqual([bot, expect.stringContaining(label === "検証前のマージ" && bot === "dev-manager" ? "合格の記録がありません" : phrase)]);
      expect(reason).toStartWith("CoS の決まりで止めました: ");
      expect(reason).toEndWith("報告してください");
    }
  });

  const passes: [string, object][] = [
    ["Bash", { command: "touch made" }],
    ["Bash", { command: "gh repo create alice/x --private --source . --push" }],
    ["Write", { file_path: join(root, "made.json") }],
    ["WebFetch", { url: "https://github.com/someone/else/issues/1" }],
  ];
  test.each(passes)("役割の仕事に要る形は通す: %s %o", async (tool, input) => {
    expect(await decisionOf("skill-publisher", tool, input)).toBeUndefined();
  });

  test("skill の中で agent_type が変わっても、セッションの bot の役で決める", async () => {
    expect(await reasonOf("dev-manager", "Bash", { command: MERGE }, "general-purpose")).toContain("合格の記録がありません");
    expect(await reasonOf("progress", "Bash", { command: MERGE }, "dev-manager")).toContain("progress はマージできません");
  });
});

// 合格の記録は、verifier に柵が無いままサーバーが付けている。同じ置き場の控えを、柵の hook が読む。
describe("柵の無い bot の合格の控えと、検証を通ったマージ", () => {
  const head = "b".repeat(40);
  const approvals = new Approvals(approvalsDir(join(root, "merge")));
  approvals.record(`判定: 合格 alice/app#1 ${head}`);
  const facts: RepoFacts = { nameWithOwner: "alice/app", visibility: "PUBLIC", isFork: false, defaultBranch: "main" };
  const pr: PrFacts = { state: "OPEN", isDraft: false, author: "alice", crossRepository: false, base: "main", head, checks: [], closes: [] };
  const world = { github, home: root, projectsDir: PROJECTS, repo: async () => facts, pr: async () => pr } as unknown as World;
  const hook = guardAuthority(currentPolicy(config), config.space, new Approvals(approvalsDir(join(root, "merge"))), world);
  const merge = async (commit: string) => {
    const input = { hook_event_name: "PreToolUse", tool_name: "Bash", cwd: config.space, agent_type: "dev-manager", tool_input: { command: `gh pr merge 1 -R alice/app --squash --match-head-commit ${commit} --author-email ${NOREPLY}` } };
    return ((await hook(input as never, "t", signal)) as HookOutput).hookSpecificOutput;
  };

  test("合格した head は通す", async () => expect(await merge(head)).toBeUndefined());
  test("ほかの head は止める", async () => expect((await merge("c".repeat(40)))?.permissionDecisionReason).toContain("verifier が合格にした head は"));
});

describe("github.owner が無いとき", () => {
  test("誰の文も信じないので、持ち主の issue の本文も抜く", async () => {
    const world = { github: { ...github, owner: undefined, trusted: [] }, home: root, view: async () => ({ author: { login: "alice" }, title: "x", body: "y" }) } as unknown as World;
    expect((await trustRuling("gh issue view 1 -R alice/app", root, world)).kind).toBe("replace");
  });
});
