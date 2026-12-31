import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Approvals, denyApprovalsAccess } from "../src/server/approvals.ts";
import { guardAuthority } from "../src/server/authority.ts";
import { denyDevWorker } from "../src/server/devguard.ts";
import { denyAgentsDirWrites } from "../src/server/guard.ts";
import { capRetries, denyFinal, denyFixable, RETRY_LIMIT } from "../src/server/hooks.ts";
import { denyPublicRepo } from "../src/server/publicguard.ts";
import type { World } from "../src/server/world.ts";
import { github, policy, PROJECTS, SPACE, signal, type HookOutput } from "./support.ts";

const RETRY = "（形を直す";
const WORKTREE = `${PROJECTS}/demo.wt/x`;
const PUSH = `git -C ${WORKTREE} push -u origin 1-x`;

const world = {
  github,
  projectsDir: PROJECTS,
  home: "/srv/k",
  repo: async (repo: string) => ({ nameWithOwner: repo, visibility: "PRIVATE", isFork: false, defaultBranch: "main" }),
  look: async (repo: string) => ({ facts: await world.repo(repo) }),
  pushUrls: async () => ["https://github.com/alice/demo.git"],
  git: async () => ({ out: "", code: 1 }),
} as unknown as World;

const places = { agentsRoot: "/srv/cos", home: "/srv/k/.cos", space: "/srv/k/.cos/space", settingsFile: "/srv/k/.cos/config.json" };

type Hook = ReturnType<typeof guardAuthority>;

async function reasonOf(hook: Hook, command: string, agent = "implementer"): Promise<string | undefined> {
  const input = { hook_event_name: "PreToolUse", cwd: "/tmp", agent_id: "a", agent_type: agent, tool_name: "Bash", tool_input: { command } } as never;
  const output = ((await hook(input, "t", signal)) as HookOutput).hookSpecificOutput;
  return output?.permissionDecision === "deny" ? output.permissionDecisionReason : undefined;
}

const approvals = () => new Approvals(join(mkdtempSync(join(tmpdir(), "cos-fixable-")), "approvals"));
const authority = () => guardAuthority(policy, SPACE, approvals(), world);
const dev = () => denyDevWorker(policy, SPACE, PROJECTS);

describe("打ち直せる理由", () => {
  test.each([
    ["名義の環境変数を足して commit と push を並べる", `GIT_AUTHOR_NAME=x git -C ${WORKTREE} commit -m y && ${PUSH}`],
    ["git config と push を並べる", `git -C ${WORKTREE} config user.name x && git -C ${WORKTREE} commit -m y && ${PUSH}`],
    ["push に -c を付ける", `git -c user.name=x -C ${WORKTREE} push -u origin 1-x`],
  ])("%sと、打ち方を添えて止める", async (_, command) => {
    const reason = await reasonOf(authority(), command);
    expect(reason).toContain(RETRY);
    expect(reason).toContain("push -u origin <ブランチ>");
    expect(reason).not.toContain("止めたのはこの操作だけです");
  });

  test("上書きの無い push だけのコマンドは通る", async () => {
    expect(await reasonOf(authority(), PUSH)).toBeUndefined();
    expect(await reasonOf(dev(), PUSH)).toBeUndefined();
  });

  test.each([
    ["ブランチ名の無い push", "git push"],
    ["HEAD を送る push", "git push origin HEAD"],
  ])("%sは打ち直せる", async (_, command) => {
    expect(await reasonOf(dev(), command)).toContain(RETRY);
  });

  test("本体の checkout を読むだけのコマンドは、Read への打ち直しを案内する", async () => {
    expect(await reasonOf(denyAgentsDirWrites(policy, places), "cat /srv/cos/README.md", "skill-publisher")).toContain(RETRY);
  });
});

describe("止まる理由", () => {
  const stops: [string, () => Hook, string, string][] = [
    ["public のリポジトリを作る", () => denyPublicRepo(policy, github), "gh repo create alice/x --public", "implementer"],
    ["強制の push", dev, "git push --force origin 1-x", "implementer"],
    ["リモートのブランチを消す push", dev, "git push origin :1-x", "implementer"],
    ["既定のブランチへの push", dev, "git push origin main", "implementer"],
    ["ブランチを -D で消す", dev, "git branch -D 1-x", "implementer"],
    ["デプロイ", dev, "bun run deploy", "implementer"],
    ["合格の記録を読む", () => denyApprovalsAccess("/srv/k/.cos"), "cat /srv/k/.cos/approvals/key", "implementer"],
    ["本体の checkout を消す", () => denyAgentsDirWrites(policy, places), "rm /srv/cos/README.md", "skill-publisher"],
  ];

  test.each(stops)("%sは、打ち直しを案内しない", async (_, hook, command, agent) => {
    const reason = await reasonOf(hook(), command, agent);
    expect(reason).toContain("止めたのはこの操作だけです");
    expect(reason).not.toContain("形を直");
  });
});

describe("打ち直しの上限", () => {
  async function run(hook: Hook, reasons: string[], agent_id = "a") {
    const shown: string[] = [];
    for (const _ of reasons) {
      const output = (await hook({ hook_event_name: "PreToolUse", agent_id } as never, "t", signal)) as HookOutput;
      shown.push(output.hookSpecificOutput!.permissionDecisionReason!);
    }
    return shown;
  }
  const hookOf = (make: (reason: string) => ReturnType<typeof denyFinal>, reasons: string[]): Hook => {
    const queue = [...reasons];
    return async () => make(queue.shift()!);
  };

  test(`同じ理由は ${RETRY_LIMIT} 回目から、打ち直さないように伝える。パスやブランチの違いは同じ理由に数える`, async () => {
    const reasons = ["a-1", "b-2", "c-3", "d-4"].map((branch) => `${branch} は読み取れません（形を直す）`);
    const shown = await run(capRetries(hookOf(denyFixable, reasons), new Map()), reasons);
    expect(shown.map((reason) => reason.includes("もう打ち直さないでください"))).toEqual([false, false, true, true]);
  });

  test("違う理由と、ほかの bot の分は数えない", async () => {
    const counts = new Map<string, number>();
    const reasons = ["名義を直してください（形を直す）", "宛先を書いてください（形を直す）", "番号で書いてください（形を直す）"];
    const shown = await run(capRetries(hookOf(denyFixable, reasons), counts), reasons);
    for (const agent of ["b", "c"]) shown.push(...(await run(capRetries(hookOf(denyFixable, reasons), counts), reasons.slice(0, 1), agent)));
    expect(shown.some((reason) => reason.includes("もう打ち直さないでください"))).toBe(false);
  });

  test("止まる理由の文は、何回でも変えない", async () => {
    const reasons = Array<string>(RETRY_LIMIT + 1).fill("削除はできません");
    const shown = await run(capRetries(hookOf(denyFinal, reasons), new Map()), reasons);
    expect(new Set(shown).size).toBe(1);
  });

  test("通すときは何も足さない", async () => {
    expect(await capRetries(async () => ({}), new Map())({ hook_event_name: "PreToolUse" } as never, "t", signal)).toEqual({});
  });
});
