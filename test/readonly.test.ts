import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { gateTools } from "../src/server/access.ts";
import { denyAgentsDirWrites } from "../src/server/guard.ts";
import { denyReadOnlyWrites, writeViolation } from "../src/server/readonly.ts";

import { defaults, policy, tracker } from "./support.ts";

const root = join(import.meta.dir, "..");
const TRACKER = "bun ~/tracker/scripts/tracker.ts";
const SCRIPT = "/opt/tools/search.py";
const extras = { tracker, scripts: [SCRIPT] };

describe("読むだけの bot の Bash", () => {
  const denied = [
    "echo x > /tmp/a",
    "echo x >> ~/projects/x/docs/now.md",
    "echo x>/tmp/a",
    "cat a 2> /tmp/log",
    "cat a &> /tmp/log",
    "echo x | tee /tmp/a",
    "touch a",
    "rm -rf a",
    "sed -i '' s/a/b/ f",
    "python3 -c 'open(\"a\",\"w\")'",
    "bash -c 'touch a'",
    "env touch a",
    "FOO=1 git log",
    "git log & touch a",
    "ls $(touch a)",
    "ls `touch a`",
    'echo "$(touch a)"',
    'echo "`touch a`"',
    "echo $GH_TOKEN",
    "cat <(touch a)",
    "ls *(e:'touch a':)",
    "ls\ntouch a",
    "ls # it's\ntouch a # '",
    "find . -delete",
    "find . -exec touch a ;",
    "find . -fprint a",
    "sort -o a b",
    "sort -uo a b",
    "sort --output=a b",
    "uniq a b",
    "rg --pre ./x y",
    "git push",
    "git push origin main",
    "git -C /tmp/x push",
    "git commit -m x",
    "git checkout main",
    "git fetch",
    "git branch new",
    "git branch -D old",
    "git remote add x y",
    "git worktree add ../x",
    "git -c alias.log='!touch a' log",
    "git log --output=/tmp/a",
    "git diff --outpu /tmp/a",
    "git diff --ext-diff",
    "git stash",
    "gh issue create --title x --body y",
    "gh issue comment 1 --body x",
    "gh issue edit 1 --add-label x",
    "gh pr create --fill",
    "gh pr merge 1",
    "gh pr edit 1 --body x",
    "gh repo create x --private",
    "gh repo delete x",
    "gh repo clone x",
    "gh auth token",
    "gh pr view 1 --web",
    "gh pr view -w",
    "gh api repos/a/b/issues -f title=x",
    "gh api -X POST repos/a/b/issues",
    "gh api -XPOST repos/a/b/issues",
    "gh api --method=PATCH repos/a/b",
    "gh api -F a=b --method GET x",
    "gh api repos/a/b --input body.json",
    "gh api -H 'X-HTTP-Method-Override: DELETE' repos/a/b",
    "gh api graphql -f query='mutation { x }'",
    "gh api -H 'Accept: application/vnd.github.raw' -H 'X-HTTP-Method-Override: DELETE' repos/a/b",
    "gh api --header 'Accept: application/vnd.github.raw\\nX-HTTP-Method-Override: DELETE' repos/a/b",
    "gh api repos/a/b -H",
    `${TRACKER} note alice/x#1 進んだ`,
    `${TRACKER} new --title x`,
    `${TRACKER} claim 1 --session x`,
    `${TRACKER} context`,
    "bun run build",
    "bun scripts/sync.ts",
    "constructor x",
    "python3 /opt/tools/other.py x",
    `${SCRIPT} x > /tmp/a`,
    "curl -X POST https://example.com",
  ];
  for (const command of denied) test(`止める: ${JSON.stringify(command)}`, () => expect(writeViolation(command, extras)).toBeString());

  const allowed = [
    "ls ~/Documents | grep -i oss",
    'ls "$HOME/Documents" 2>/dev/null',
    "grep -i -n 'oss' ~/projects/index.json | head -20",
    "cat ~/Documents/notes/lists/merged.md 2>&1 | head -40",
    'git -C ~/Documents/notes log --all --date=iso -15 --format="%h %ad %an %s"',
    "git -C ~/Documents/x status -sb && git -C ~/Documents/x worktree list",
    "git --no-pager -C /tmp branch -a --merged=main",
    "git remote -v; git remote get-url origin",
    "gh issue view 22 -R alice/notes --json comments --jq '.comments[-5:][] | .createdAt + \" \" + .body'",
    'gh search prs --author alice --merged --merged-at ">=2025-12-28" --limit 200 --json repository,url',
    "gh pr list -R alice/cos-app --state all || true",
    "gh api repos/alice/x/contents --jq '.[].name'",
    "gh api -H 'Accept: application/vnd.github.raw' repos/alice/x/contents/README.md",
    'gh api --header "Accept: application/vnd.github.raw+json" repos/alice/x/contents/README.md | head -40',
    "gh api --method GET search/issues -f q='author:alice is:pr' --jq .total_count",
    `${TRACKER} find alice/notes`,
    `${TRACKER} links alice/notes#22 --json`,
    "find ~/Documents -maxdepth 1 -name '*oss*'",
    `${SCRIPT} "Bun 1.4" --days 7`,
    `python3 ${SCRIPT} x`,
    "date '+%Y-%m-%d %H:%M'",
    "echo 'a > b & c'",
  ];
  for (const command of allowed) test(`通す: ${command}`, () => expect(writeViolation(command, extras)).toBeUndefined());
});

describe("読むだけの柵の hook", () => {
  const call = (agent_type: string | undefined, tool_name: string, tool_input: unknown, hook = denyReadOnlyWrites(policy, tracker)) =>
    hook(
      { hook_event_name: "PreToolUse", session_id: "s", transcript_path: "", cwd: "/tmp", agent_type, tool_name, tool_input, tool_use_id: "t" } as never,
      "t",
      { signal: new AbortController().signal },
    ) as Promise<{ hookSpecificOutput?: { permissionDecision?: string } }>;
  const decision = async (...args: Parameters<typeof call>) => (await call(...args)).hookSpecificOutput?.permissionDecision;

  for (const tool of ["Write", "Edit", "NotebookEdit"]) {
    test(`${tool} を止める`, async () => expect(await decision("progress", tool, { file_path: "/tmp/a" }, gateTools(policy))).toBe("deny"));
  }
  test("書き込む Bash を止め、読む Bash を通す", async () => {
    expect(await decision("progress", "Bash", { command: "touch a" })).toBe("deny");
    expect(await decision("progress", "Bash", { command: "git log" })).toBeUndefined();
  });
  test("ほかの bot の書き込みには口を出さない", async () => {
    expect(await decision("skill-publisher", "Bash", { command: "touch a" })).toBeUndefined();
  });
  test("どの bot か分からない操作は止める", async () => {
    expect(await decision(undefined, "Bash", { command: "ls" }, gateTools(policy))).toBe("deny");
  });
  test("読むだけの bot は、定義の置き場を Bash で読める。ほかの bot は今までどおり止まる", async () => {
    const guard = denyAgentsDirWrites(policy, { agentsRoot: root, home: "/tmp/cos-home", space: "/tmp/cos-home/space", settingsFile: "/tmp/cos-home/config.json" });
    const input = { command: `git -C ${root} log` };
    expect(await decision("progress", "Bash", input, guard)).toBeUndefined();
    expect(await decision("skill-publisher", "Bash", input, guard)).toBe("deny");
  });
});

describe("本番の定義", () => {
  const agents = defaults;
  for (const name of ["progress", "dev-manager"]) {
    test(`${name} は、書く道具と記憶を持たない`, () => {
      const agent = agents.find((candidate) => candidate.name === name);
      expect(agent?.loadable).toBe(true);
      // memory を付けると Claude Code が Write と Edit を足す。
      expect(agent?.memory).toBeUndefined();
      expect(agent?.tools).toBeDefined();
      expect(agent!.tools!.filter((tool) => /^(Write|Edit|NotebookEdit)/.test(tool))).toEqual([]);
    });
  }
});
