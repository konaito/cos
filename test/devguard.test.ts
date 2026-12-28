import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { denyDevWorker, devViolation, writableByWorker } from "../src/server/devguard.ts";
import { policy, PROJECTS } from "./support.ts";

const W = "~/projects/x.wt/fix";

describe("実装する bot の Bash", () => {
  const denied = [
    "git push",
    "git push origin",
    "git push origin main",
    `git -C ${W} push -u origin main`,
    "git push origin HEAD",
    "git push origin HEAD:main",
    "git push origin fix:main",
    "git push -f origin fix",
    "git push --force-with-lease origin fix",
    "git push origin +fix",
    "git push origin --delete fix",
    "git push origin :fix",
    "git push --mirror origin",
    "git push --all origin",
    "git add -A && git commit -m x && git push origin main",
    "bash -c 'git push origin main'",
    "timeout 60 git push origin main",
    "GIT_SSH=x env A=b git push --force origin fix",
    "echo $(git push origin main)",
    "/usr/bin/git push origin main",
    "git branch -D old",
    "git worktree remove ../x",
    "gh pr merge 1 --squash",
    "gh pr close 1",
    "gh pr review 1 --approve",
    "gh issue close 1",
    "gh issue delete 1",
    "gh repo delete x --yes",
    "gh repo edit --visibility public",
    "gh repo create alice/y --private",
    "gh release create v1",
    "gh workflow run deploy.yml",
    "gh api -X PUT repos/alice/x/pulls/1/merge",
    "gh api -X DELETE repos/alice/x",
    "gh secret set A",
    "bunx void deploy",
    "bun run deploy",
    "bun run deploy:prod",
    "npx wrangler deploy",
    "npm publish",
    "timeout 600 bunx void deploy",
  ];
  for (const command of denied) test(`止める: ${command}`, () => expect(devViolation(command, "implement")).toBeString());

  const allowed = [
    `git -C ${W} push -u origin 12-fix-readme`,
    `cd ${W} && bun test && git push -u origin 12-fix-readme`,
    `git -C ${W} commit -m "deploy の説明を直す; git push origin main はしない"`,
    `git -C ~/projects/x worktree add -b 12-fix ${W} origin/main`,
    "git -C ~/projects/x fetch origin",
    "gh repo clone alice/x ~/projects/x",
    "gh issue create -R alice/x --title 'publish の手順' --body '目的' --assignee alice",
    "gh issue edit 12 -R alice/x --add-assignee alice",
    "gh pr create -R alice/x --head 12-fix --title 'deploy の節を直す' --body-file /tmp/b.md",
    "gh pr view 3 -R alice/x --json url,state",
    "grep -rn deploy .",
    "bun run build 2>&1 | tail -5",
  ];
  for (const command of allowed) test(`通す: ${command}`, () => expect(devViolation(command, "implement")).toBeUndefined());
});

describe("検証する bot の Bash", () => {
  for (const command of [
    `git -C ${W} push -u origin 12-fix`,
    "git commit -am x",
    "git stash",
    "gh pr comment 1 --body x",
    "gh pr review 1 --approve",
    "gh pr merge 1",
    "gh issue create --title x --body y",
  ])
    test(`止める: ${command}`, () => expect(devViolation(command, "verify")).toBeString());
  for (const command of ["gh pr diff 1 -R alice/x", `cd ${W} && bun install && bun test`, `git -C ${W} status --porcelain`, `git -C ${W} rev-parse HEAD`])
    test(`通す: ${command}`, () => expect(devViolation(command, "verify")).toBeUndefined());
});

describe("ワーカーが書ける場所", () => {
  const home = homedir();
  const space = join(home, ".cos", "space");
  const ok = (path: string) => writableByWorker(path, "/tmp", space, PROJECTS);
  test("worktree と作業の置き場には書ける", () => {
    expect(ok(join(home, "projects/x.wt/fix/README.md"))).toBe(true);
    expect(ok(join(space, "work/implementer/body.md"))).toBe(true);
    expect(ok("/tmp/body.md")).toBe(true);
  });
  test("本体の checkout、worktree の置き場の直下、設定には書けない", () => {
    for (const path of ["projects/x/README.md", "projects/x.wt/README.md", "projects/a.md", ".claude/CLAUDE.md", "projects/x.wt/fix/../../x/README.md"]) {
      expect(ok(`${home}/${path}`)).toBe(false);
    }
  });

  const decision = async (agent_type: string, tool_name: string, tool_input: unknown) =>
    ((await denyDevWorker(policy, space, PROJECTS)(
      { hook_event_name: "PreToolUse", session_id: "s", transcript_path: "", cwd: "/tmp", agent_id: "a", agent_type, tool_name, tool_input, tool_use_id: "t" } as never,
      "t",
      { signal: new AbortController().signal },
    )) as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision;
  test("検証する bot は、どこにも書けない", async () => {
    expect(await decision("verifier", "Write", { file_path: "/tmp/a" })).toBe("deny");
    expect(await decision("implementer", "Write", { file_path: "/tmp/a" })).toBeUndefined();
  });
  test("skill-publisher の main への push には口を出さない", async () => {
    expect(await decision("skill-publisher", "Bash", { command: "git push origin main" })).toBeUndefined();
  });
});

test("実装と検証の役は、標準の定義の1体ずつだけが持つ", () => {
  expect(policy.agents.filter((agent) => policy.is(agent.name, "implement")).map((agent) => agent.name)).toEqual(["implementer"]);
  expect(policy.agents.filter((agent) => policy.is(agent.name, "verify")).map((agent) => agent.name)).toEqual(["verifier"]);
});
