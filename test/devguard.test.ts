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
    "git worktree remove --force ../x",
    "git worktree remove -f ../x",
    "git worktree remove ../x.wt/verify-7-v1",
    "git branch -d -f old",
    "git branch --delete --force old",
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
    "git -C ~/projects/x worktree remove ~/projects/x.wt/old",
    "git -C ~/projects/x branch -d old",
    "git -C ~/projects/x branch --delete old",
    "git config --global pull.rebase true",
    "rm ~/projects/x.wt/fix/notes.txt",
    "gh repo clone alice/x ~/projects/x",
    "gh issue create -R alice/x --title 'publish の手順' --body '目的' --assignee alice",
    "gh issue edit 12 -R alice/x --add-assignee alice",
    "gh pr create -R alice/x --head 12-fix --title 'deploy の節を直す' --body-file /tmp/b.md",
    "gh pr view 3 -R alice/x --json url,state",
    "grep -rn deploy .",
    "bun run build 2>&1 | tail -5",
  ];
  for (const command of allowed) test(`通す: ${command}`, () => expect(devViolation(command, "implement")).toBeUndefined());

  for (const tail of ["2>&1", "2>&1 | tail -3", ">/dev/null 2>&1", ">&2"]) {
    test(`出力のまとめ先は、ブランチの名前に数えない: ${tail}`, () => {
      expect(devViolation(`git -C ${W} push -u origin 12-fix ${tail}`, "implement")).toBeUndefined();
      expect(devViolation(`git -C ${W} push origin main ${tail}`, "implement")).toContain("直接 push しないで");
    });
  }

  test("出力のまとめ先の後ろの語も、送るブランチとして読む", () => {
    expect(devViolation(`git -C ${W} push origin 2>&1 main`, "implement")).toContain("直接 push しないで");
  });

  test("ブランチの名前の無い push は、出力の指定を付けても通さない", () => {
    for (const tail of [">> out.log 2>&1", "> out.log", "2>&1"]) expect(devViolation(`git -C ${W} push ${tail}`, "implement")).toBeString();
  });

  test("ファイルへの出力を付けた push は、リダイレクトだと伝えて断る", () => {
    const reason = devViolation(`git -C ${W} push -u origin 12-fix > push.log`, "implement");
    expect(reason).toContain("リダイレクト");
    expect(reason).not.toContain("から読み取れません");
  });
});

describe("検証の台本を全部流す指定", () => {
  const V = `${W}/.claude/skills/verify-app/scripts/app-verify.ts`;
  const whole = [
    `bun ${V} all`,
    `bun ${V} drive all`,
    `bun ${V} drive chat all`,
    `cd ${W} && caffeinate -i bun .claude/skills/verify-app/scripts/app-verify.ts all > /tmp/all.log 2>&1`,
    `V=${V}; bun $V cleanup; caffeinate -i bun $V all 2>&1 | tail -5`,
    `export COS_X=1 V="${V}"; bun "\${V}" drive all`,
    `W=${W}; S=$W/.claude/skills/verify-app/scripts/app-verify.ts; nohup caffeinate -i bun $S drive all > /tmp/a.log 2>&1 &\nsleep 590; tail /tmp/a.log`,
    `V=${V}; for f in chat all; do bun $V drive $f; done`,
    `V=${V}; F="drive all"; bun $V $F`,
    `cd ${W}/.claude/skills/verify-app/scripts && ./run.sh all`,
    `bash ${W}/.claude/skills/verify-app/check.sh --all`,
    `cat > /tmp/all.sh <<'EOF'\nbun ${V} all\nEOF\nbash /tmp/all.sh`,
  ];
  for (const command of whole) {
    test(`実装する bot では止める: ${command}`, () => expect(devViolation(command, "implement")).toContain("変更に関係する機能の名前"));
    test(`検証する bot では通す: ${command}`, () => expect(devViolation(command, "verify")).toBeUndefined());
  }

  const part = [
    `bun ${V} drive chat scroll`,
    `V=${V}; for f in chat open; do bun $V drive $f; done; echo all`,
    `V=${V}; bun $V drive chat > /tmp/all.log; grep -v all /tmp/all.log`,
    `pgrep -f "${V} drive all"`,
    `grep -rn all ${V}`,
    `git -C ${W} add ${V} && git -C ${W} commit -m "app-verify.ts all を直す"`,
    `cd ${W}/.claude/skills/verify-app/scripts && agent-browser close --all`,
    `V=${V}; bun $V run chat scroll; bun $V wait`,
    `cat > /tmp/body.md <<'EOF'\n確かめ方は \`bun ${V} all\`\nEOF`,
    `python3 - <<'EOF'\ntext = "x"\n# bun ${V} all\nEOF`,
    `bun install --all && bun ${V} drive chat`,
  ];
  for (const command of part) test(`通す: ${command}`, () => expect(devViolation(command, "implement")).toBeUndefined());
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
