import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { denyAgentsDirWrites, onlyPreparesWorktree } from "../src/server/guard.ts";
import { isInside, mentionsPath } from "../src/server/paths.ts";
import { publicPushViolation, publicRepoViolation } from "../src/server/publicguard.ts";
import { projectsDir } from "../src/server/transcript.ts";
import type { Visibility } from "../src/server/world.ts";
import { policy } from "./support.ts";

describe("public のリポジトリを作らせない", () => {
  const denied = [
    "gh repo create alice/x --public --source . --push",
    "gh repo create alice/x --source . --push",
    "gh repo create alice/x --internal",
    "cd /tmp/x && git init && gh repo create x --source . --push",
    "gh repo edit alice/x --visibility public --accept-visibility-change-consequences",
    "gh repo edit alice/x --visibility=public",
    "gh gist create notes.md --public",
    "gh api user/repos -f name=x",
    "gh api -X POST /user/repos -f name=x -F private=false",
    "gh api -X PATCH repos/alice/x -f visibility=public",
    `curl -X POST https://api.github.com/user/repos -d '{"name":"x"}'`,
    `curl -X PATCH https://api.github.com/repos/alice/x -d '{"private": false}'`,
  ];
  for (const command of denied) {
    test(`止める: ${command}`, () => {
      expect(publicRepoViolation(command)).toBeString();
    });
  }

  const allowed = [
    "gh repo create alice/x --private --source /tmp/x --push",
    "gh repo view alice/x --json visibility,url",
    "gh repo edit alice/x --description 'スキル'",
    "gh repo edit alice/x --visibility private --accept-visibility-change-consequences",
    "gh api user/repos --jq '.[].name'",
    "gh api repos/alice/x/contents --jq '.[].name'",
    "gh api -X POST user/repos -f name=x -F private=true",
    "gh gist create notes.md",
    "git -C /tmp/x commit -m 'public にしない'",
  ];
  for (const command of allowed) {
    test(`通す: ${command}`, () => {
      expect(publicRepoViolation(command)).toBeUndefined();
    });
  }
});

describe("語を含むだけの読むコマンドは止めない", () => {
  const reads = [
    "grep -rn 'gh repo create' src",
    "rg 'gh repo create' docs",
    "git log --oneline --grep 'gh repo create'",
    "gh search issues 'gh repo create' --repo alice/open",
    "git -C /tmp/alice.wt/push-visibility-fallback log --oneline -3",
    "git -C /tmp/x diff origin/main...215-push-budget",
    "cd /tmp/x && git status && git log --grep push | head -5",
  ];
  for (const command of reads) {
    test(`通す: ${command}`, async () => {
      expect(publicRepoViolation(command)).toBeUndefined();
      expect(await publicPushViolation(command, tmpdir(), async () => "PUBLIC", async () => "origin\thttps://github.com/alice/open.git (push)")).toBeUndefined();
    });
  }

  const acts = ["git log --oneline; git push origin work", "cat notes.txt | sh -c 'git push origin work'", "git status && git -C /tmp/x push origin work"];
  for (const command of acts) {
    test(`読むコマンドが混ざっていても止める: ${command}`, async () => {
      expect(await publicPushViolation(command, tmpdir(), async () => "PUBLIC", async () => "origin\thttps://github.com/alice/open.git (push)")).toBeString();
    });
  }

  test("読むコマンドの後ろで作るものは止める", () => {
    expect(publicRepoViolation("git status && gh repo create alice/x --public --source . --push")).toBeString();
    expect(publicRepoViolation("grep -rn x src; gh repo create alice/x")).toBeString();
  });
});

describe("public のリポジトリに push させない", () => {
  const visibility = (map: Record<string, Visibility>) => async (repo: string) => map[repo] ?? "MISSING";
  const remotes = (text: string) => async () => text;

  test("remote が public なら止める", async () => {
    const reason = await publicPushViolation(
      "git push origin main",
      tmpdir(),
      visibility({ "alice/open": "PUBLIC" }),
      remotes("origin\tgit@github.com:alice/open.git (push)"),
    );
    expect(reason).toContain("alice/open");
  });

  test("remote が private なら通す", async () => {
    const reason = await publicPushViolation(
      "git -C /tmp push -u origin main",
      tmpdir(),
      visibility({ "alice/closed": "PRIVATE" }),
      remotes("origin\thttps://github.com/alice/closed.git (push)"),
    );
    expect(reason).toBeUndefined();
  });

  test("コマンドに直書きした public の URL も止める", async () => {
    const reason = await publicPushViolation(
      "git push https://github.com/alice/open.git main",
      tmpdir(),
      visibility({ "alice/open": "PUBLIC" }),
      remotes(""),
    );
    expect(reason).toContain("PUBLIC");
  });

  test("公開範囲を確かめられなければ止める", async () => {
    const reason = await publicPushViolation(
      "git push origin main",
      tmpdir(),
      async () => {
        throw new Error("gh が落ちた");
      },
      remotes("origin\tgit@github.com:alice/any.git (push)"),
    );
    expect(reason).toContain("確認できませんでした");
  });

  test("push でないコマンドは調べない", async () => {
    let asked = false;
    const reason = await publicPushViolation(
      "git status",
      tmpdir(),
      async () => {
        asked = true;
        return "PUBLIC";
      },
      remotes("origin\tgit@github.com:alice/open.git (push)"),
    );
    expect(reason).toBeUndefined();
    expect(asked).toBe(false);
  });
});

describe("定義とコードの置き場の内か外か", () => {
  const root = mkdtempSync(join(tmpdir(), "cos-guard-"));
  const repo = join(root, "repo");
  const space = join(root, "space");
  mkdirSync(join(repo, ".claude", "agents"), { recursive: true });
  mkdirSync(space, { recursive: true });
  symlinkSync(repo, join(space, "link-to-repo"));

  test("中のファイルは内", () => {
    expect(isInside(repo, join(repo, ".claude", "agents", "researcher.md"), space)).toBe(true);
  });
  test("まだ無いファイルも内", () => {
    expect(isInside(repo, join(repo, "src", "new.ts"), space)).toBe(true);
  });
  test("作業場所のファイルは外", () => {
    expect(isInside(repo, join(space, "work", "a.md"), space)).toBe(false);
  });
  test("相対パスは cwd から解く", () => {
    expect(isInside(repo, "work/a.md", space)).toBe(false);
  });
  test("symlink を通った先も内", () => {
    expect(isInside(repo, join(space, "link-to-repo", "README.md"), space)).toBe(true);
  });
  test("名前が前方一致するだけの隣は外", () => {
    expect(isInside(repo, join(root, "repo-other", "a.md"), space)).toBe(false);
  });
});

describe("Bash で定義とコードの置き場を指させない", () => {
  const repo = "/Users/someone/Documents/cos";
  const home = "/Users/someone";
  const places = { agentsRoot: repo, home: "/Users/someone/.cos", space: "/Users/someone/.cos/space", settingsFile: "/Users/someone/.cos/config.json" };

  const mentioned = [
    `echo x > ${repo}/.claude/agents/new.md`,
    `cat <<'EOF' > "${repo}/.claude/agents/cos.md"`,
    `cd ${repo} && git commit -am x`,
    `ls ${repo}`,
    "rm ~/Documents/cos/.claude/agents/researcher.md",
    'sed -i "" s/a/b/ "$HOME/Documents/cos/src/server/guard.ts"',
    "tee ${HOME}/Documents/cos/.claude/agents/x.md",
  ];
  for (const command of mentioned) {
    test(`指している: ${command}`, () => {
      expect(mentionsPath(command, repo, home)).toBe(true);
    });
  }

  const unrelated = [
    "ls /Users/someone/Documents/cos.wt/web-ui",
    "git -C /Users/someone/Documents/cos-skills status",
    "ls /Users/someone/.cos/space/work/skill-publisher",
    "echo cos > /tmp/x",
    "~/.claude/skills/now-search/scripts/now_search.py cos",
  ];
  for (const command of unrelated) {
    test(`指していない: ${command}`, () => {
      expect(mentionsPath(command, repo, home)).toBe(false);
    });
  }

  const call = (toolName: string, toolInput: Record<string, unknown>) =>
    denyAgentsDirWrites(policy, places)(
      { hook_event_name: "PreToolUse", tool_name: toolName, tool_input: toolInput, cwd: "/tmp" } as never,
      undefined,
      { signal: new AbortController().signal },
    ) as Promise<{ hookSpecificOutput?: { permissionDecision?: string } }>;

  const prepares = [
    `git -C ${repo} fetch origin`,
    `git -C ${repo} fetch origin; git -C ${repo} worktree list && git -C ${repo} log --oneline -3 origin/main`,
    `git -C ${repo} fetch origin pull/12/head`,
    `git -C ${repo} fetch -q origin main 2>&1`,
    `git -C ${repo} worktree add -b 12-fix ${repo}.wt/fix origin/main && cd ${repo}.wt/fix && ls`,
    `git -C ${repo} worktree add --detach ${repo}.wt/verify-12 ${"a".repeat(40)}`,
    `ls ${repo}/docs 2>/dev/null; cat ${repo}/README.md | head -20`,
  ];
  test.each(prepares)("worktree を作るまでの操作: %s", (command) => expect(onlyPreparesWorktree(command, repo)).toBe(true));

  const touches = [
    `cd ${repo} && git fetch origin`,
    `cd ${repo}/docs && ls`,
    `git -C ${repo} pull origin main`,
    `git -C ${repo} checkout main`,
    `git -C ${repo} switch 12-fix`,
    `git -C ${repo} reset --hard origin/main`,
    `git -C ${repo} commit -am x`,
    `git -C ${repo} merge origin/main`,
    `git -C ${repo} config core.hooksPath /tmp/x`,
    `git -C ${repo} fetch --upload-pack=/tmp/x origin`,
    `git -C ${repo} fetch origin +12-fix:main`,
    `git -C ${repo} fetch -q --upload-pack=/tmp/x origin`,
    `git -C ${repo} fetch /tmp/other main`,
    `git -C ${repo} -c core.fsmonitor=/tmp/x fetch origin`,
    `git -C ${repo} worktree add -B main ${repo}.wt/fix origin/main`,
    `git -C ${repo} worktree add --force ${repo}.wt/fix origin/main`,
    `git -C ${repo} worktree add -b 12-fix ${repo}/sub origin/main`,
    `git -C ${repo} worktree add -b 12-fix ${repo}.wt/../cos/sub origin/main`,
    `git -C ${repo} worktree remove ${repo}.wt/fix`,
    `git -C ${repo} fetch origin && bun install`,
    `ls ${repo} | xargs rm`,
    `echo x > ${repo}/README.md`,
    `cp /tmp/x ${repo}/README.md`,
    `R=${repo}; git -C $R fetch origin`,
  ];
  test.each(touches)("本体に触れる操作: %s", (command) => expect(onlyPreparesWorktree(command, repo)).toBe(false));

  test("worktree を作る操作を通すのは、implementer と verifier だけ", async () => {
    const as = async (agent_type: string, command: string) =>
      ((await denyAgentsDirWrites(policy, places)({ hook_event_name: "PreToolUse", agent_type, tool_name: "Bash", tool_input: { command }, cwd: "/tmp" } as never, undefined, {
        signal: new AbortController().signal,
      })) as { hookSpecificOutput?: { permissionDecisionReason?: string } }).hookSpecificOutput?.permissionDecisionReason;
    for (const bot of ["implementer", "verifier"]) {
      expect(await as(bot, prepares[0]!)).toBeUndefined();
      expect(await as(bot, `git -C ${repo} checkout main`)).toContain("形を直す");
    }
    expect(await as("skill-publisher", prepares[0]!)).toContain("Bash ではこの場所を指定せず");
  });

  test("hook は置き場を指す Bash を止め、指さない Bash は通す", async () => {
    expect((await call("Bash", { command: `echo x > ${repo}/.claude/agents/new.md` })).hookSpecificOutput?.permissionDecision).toBe("deny");
    expect((await call("Bash", { command: "ls /tmp" })).hookSpecificOutput).toBeUndefined();
  });

  test("会話の記録の正本を書き換えさせない。長い出力の置き場は通す", async () => {
    const session = join(projectsDir(), "-nowhere-space", crypto.randomUUID());
    const denied = async (tool: string, input: Record<string, unknown>) => (await call(tool, input)).hookSpecificOutput?.permissionDecision === "deny";
    expect(await denied("Bash", { command: `echo '{}' >> ${session}.jsonl` })).toBe(true);
    expect(await denied("Write", { file_path: `${session}.jsonl`, content: "x" })).toBe(true);
    expect(await denied("Edit", { file_path: `${session}/subagents/agent-a.jsonl` })).toBe(true);
    expect(await denied("Write", { file_path: `${session}/tool-results/../subagents/agent-a.jsonl`, content: "x" })).toBe(true);
    expect(await denied("Bash", { command: `head -5 ${session}/tool-results/a.txt` })).toBe(false);
  });

  test("hook は置き場への Write を止め、外への Write は通す", async () => {
    expect((await call("Write", { file_path: `${repo}/.claude/agents/new.md`, content: "x" })).hookSpecificOutput?.permissionDecision).toBe("deny");
    expect((await call("Write", { file_path: "/tmp/cos-elsewhere/a.md", content: "x" })).hookSpecificOutput).toBeUndefined();
  });
});
