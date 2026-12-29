import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { gateTools } from "../src/server/access.ts";
import { parseSimpleCommands } from "../src/server/commands.ts";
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
    // 変数と for
    "for n in 1 2; do gh pr merge $n; done",
    "for n in 1 2; do rm $n; done",
    "for c in ls rm; do $c a; done",
    "for a in -maxdepth -delete; do find . $a; done",
    'for n in $(ls); do echo "$n"; done',
    "for f in *; do cat $f; done",
    'for n in $LIST; do echo "$n"; done',
    'for n in 1; do echo "$HOMEDIR"; done',
    "for n in 1; do echo x > $n; done",
    "for n in 1; do ls; done > a",
    "for n in 1; do ls; done; echo $n",
    "for n in 1; do ls; done; rm a",
    "for n in 1; do ls",
    "for n in; do ls; done",
    "for n in 1 | rm a; do ls; done",
    "for n in 1; ls; done",
    "for n; do ls; done",
    "for path in /tmp/x; do ls; done",
    "for PATH in /tmp/x; do ls; done",
    "for i in 1 2; do echo $x; x=1; done",
    "path=/tmp/x; ls",
    "PATH=/tmp/x; ls",
    "HOME=/tmp/x; git log",
    "GIT_PAGER=x; git log",
    "http_proxy=x; gh pr list",
    "argv=1; ls",
    "x=rm; $x a",
    "x='ls -l'; $x",
    "x=-delete; find . $x",
    "x=graphql; gh api $x",
    "x=--show-token; gh auth status $x",
    "false && x=a; echo $x",
    "x=a | cat; echo $x",
    "x=a ls",
    "x=$(rm a); echo $x",
    "x=*; echo $x",
    "x=~/a; echo $x",
    "d=~; ls $d",
    "echo $x; x=a",
    "x='a[$(rm a)]'; echo \"$n[x]\"",
    "x='a[$(rm a)]'; echo \"$HOME[x]\"",
    'x=1; echo "$x[1]"',
    "x=1; echo $x:h",
    "x=1; echo ${x:-$(rm a)}",
    "echo $((1+1))",
    // 足したコマンドの、書き込みと実行になる形
    "git tag v1",
    "git tag -d v1",
    "git tag -a v1 -m x",
    "git tag -l -d v1",
    "git config user.name x",
    "git config --global user.name x",
    "git config --unset user.name",
    "git config --list",
    "git config -l",
    "git config --get http.https://github.com/.extraheader",
    "git config --get-regexp .",
    "git stash pop",
    "git stash drop",
    "git grep -O x",
    "git grep -nOless x",
    "git grep --open-files-in-pager=sh x",
    "git cat-file --filters HEAD:a",
    "git cat-file --textconv HEAD:a",
    "git ls-remote origin",
    "gh auth status --show-token",
    "gh auth status -t",
    "gh auth status -at",
    "gh auth status --json hosts",
    "gh auth login",
    "sed 1,20p a",
    "sed -n -i 1p a",
    "sed -n 1p -i a",
    "sed -n 1p a -i",
    "sed -n 'w out' a",
    "sed -n '1e rm a' a",
    "sed -n '1p;w out' a",
    "sed -n -e 1p a",
    "file -C -m magic",
    "file --compile",
    "file -z a.gz",
    "diff -l a b",
    "diff --paginate a b",
    "diff -3l a b",
    "diff -u3l a b",
    "sort -3o a b",
    "test -v 'a[$(rm a)]'",
    "test -t 'a[$(rm a)]'",
    "[ -v 'a[$(rm a)]' ]",
    "x=-v; test $x y",
    "test *",
    "command rm a",
    "command -p rm a",
    "printf '%d' 'a[$(rm a)]'",
    "ps eww",
    "env",
    "printenv",
    "ls >/dev/null/../a",
    "ls &>a",
    "ls >>a",
    "ls >&2a",
    "cat < a",
    // 文字列の値は、ほかの柵から見えない語を組み立てられる
    "for r in a b; do gh api repos/alice/${r}/issues/1; done",
    "R=alice/x; gh pr view 1 -R $R",
    "d=$HOME/x; ls $d",
    'x="a b"; echo "$x"',
    "d=appro; cat ../${d}vals/key",
    "for d in approvals; do cat ../$d/key; done",
    "for d in update; do cat ../$d/control.json; done",
    "for c in gh; do $c pr view 1 -R alice/x --json comments; done",
    // 数字でも、つなぐと語が変わる
    "n=1; cat ../x$n/key",
    'n=1; gh api "repos/alice/x/issues/$n"',
    "n=1; echo a; find . -name a$n",
    // for の中では、名前で追うコマンドを使わせない
    "for n in 1; do cd ..; cat update/control.json; done",
    "for n in 1; do ls; done",
    "for n in 1; do echo $n; cat $n; done",
    // zsh は $xé や $HOMEé を、定義の無い1つの名前として読む
    "x=1; find . $xé-exec sh -c 'touch a' ';'",
    "x=1; find . $x件",
    "find . $HOMEé-delete",
    'sort "$HOMEé-o" a',
    // zsh は $HOME:s,…,…, で値を書き換える
    "find . $HOME:s,/,-delete,",
    'find . "$HOME:s,/,-delete,"',
    "ls $HOME:h",
    "ls $HOME[1]",
    // git は省略形のフラグも受ける
    "git cat-file --text HEAD:a",
    "git cat-file --te HEAD:a",
    "git cat-file --t HEAD:a",
    "git cat-file --filt HEAD:a",
    "git log -p --textc",
    "git grep --textco x",
    "git grep --op=sh x",
    "gh pr view 1 -R alice/x --web=true",
    "sort --co=sh a",
    "sort --fi=list",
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
    "for n in 109 104; do gh pr view $n -R alice/x --json title; done",
    'for n in 109 104\ndo\n  echo "== $n"\n  gh pr view "$n" -R alice/x\ndone 2>/dev/null | head -40',
    'for n in 1; do echo "PR $n: ok"; done',
    "for r in 1 2; do for n in 3 4; do gh pr view $n -R alice/x; gh issue view $r -R alice/x; done; done",
    'n=7; m=$n; gh pr view "$m" -R alice/x && git -C /tmp/x log -n $n',
    'for n in 1 2; do echo "== ${n}件"; gh pr view $n -R alice/x --json title | head -5; done',
    "ls >/dev/null 2>&1",
    "ls &>/dev/null; ls 2>>/dev/null; echo x >&2; cat </dev/null",
    "which bun git && command -v gh; type -a node",
    "du -sh /tmp/x | sort -h; df -h",
    "file a.png; realpath a; readlink a; diff -u a b; cmp a b; shasum a",
    "test -f a && echo yes; [ -d /tmp/x ] || echo no",
    "sed -n '1,20p' a",
    "git log --oneline | sed -n '5p;10,$p'",
    "git cat-file -p HEAD; git cat-file -t HEAD:README.md",
    "git tag; git tag -l 'v*' --sort=-creatordate; git tag -n5 --contains=HEAD",
    "git config --get remote.origin.url; git config user.name; git config --global --get user.email",
    "git stash list",
    "git grep -n -e TODO HEAD -- src",
    "git show-ref --tags; git check-ignore -v a",
    "gh auth status; gh auth status -h github.com --active",
  ];
  for (const command of allowed) test(`通す: ${command}`, () => expect(writeViolation(command, extras)).toBeUndefined());
});

// ほかの柵が使う読み方は、足した形を読まないままにする。
describe("ほかの柵の読み方", () => {
  for (const command of ["echo $n", "for n in 1; do echo $n; done", "x=1; ls &>/dev/null", "ls >>/dev/null", "echo x >&2"]) {
    test(`読めないまま: ${command}`, () => expect(parseSimpleCommands(command)).toHaveProperty("unreadable"));
  }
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
