import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyDefaults } from "../src/server/agents.ts";
import { Approvals } from "../src/server/approvals.ts";
import { guardAuthority } from "../src/server/authority.ts";
import { currentPolicy, sessionOptions } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { denyPublicRepo, publicPushViolation, publicRepoViolation } from "../src/server/publicguard.ts";
import type { RepoFacts, Visibility, World } from "../src/server/world.ts";
import { github, policy, ROOT, signal, SPACE, type HookOutput } from "./support.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "cos-fence-")));
const dirOf = (name: string) => {
  const dir = join(root, name);
  mkdirSync(dir);
  return dir;
};
const PRIVATE = dirOf("closed");
const PUBLIC = dirOf("open");
const OWN = dirOf("cos-app");
const LOCAL = dirOf("local");
const EMPTY = dirOf("empty");

const remoteLines = (url: string) => `origin\t${url} (fetch)\norigin\t${url} (push)\n`;
const REMOTES: Record<string, string> = {
  [PRIVATE]: remoteLines("https://github.com/alice/closed.git"),
  [PUBLIC]: remoteLines("git@github.com:alice/open.git"),
  [OWN]: remoteLines("https://github.com/alice/cos-app.git"),
  [LOCAL]: remoteLines("/srv/bare.git"),
};
const remotes = async (dir: string) => REMOTES[dir] ?? "";

const REPOS: Record<string, Visibility> = { "alice/closed": "PRIVATE", "alice/open": "PUBLIC", "alice/cos-app": "PRIVATE", "someone/lib": "PUBLIC" };
const visibility = async (repo: string) => REPOS[repo.toLowerCase()] ?? "MISSING";

const world: World = {
  github,
  home: root,
  projectsDir: root,
  view: async () => ({ author: { login: "alice" } }),
  authors: async () => [],
  repo: async (repo): Promise<RepoFacts | undefined> => {
    const found = REPOS[repo.toLowerCase()];
    return found && { nameWithOwner: repo, visibility: found, isFork: false, defaultBranch: "main" };
  },
  pr: async () => {
    throw new Error("使いません");
  },
  pushUrls: async (dir) => [dir === PUBLIC ? "https://github.com/alice/open.git" : "https://github.com/alice/closed.git"],
  outgoing: async () => ({ emails: [], files: [], text: "" }),
  seed: async () => {
    throw new Error("使いません");
  },
  exists: () => false,
  read: () => "",
};

const OTHER = "skill-publisher";
const BUILDER = "implementer";

const input = (agent_type: string, command: string, cwd: string) => ({ hook_event_name: "PreToolUse", cwd, agent_id: "a", agent_type, tool_name: "Bash", tool_input: { command } }) as never;

async function authority(bot: string, command: string, cwd = PRIVATE): Promise<string | undefined> {
  const approvals = new Approvals(join(mkdtempSync(join(tmpdir(), "cos-approvals-")), "approvals"));
  const hook = (guardAuthority as (...args: unknown[]) => ReturnType<typeof guardAuthority>)(policy, SPACE, approvals, world, remotes);
  return ((await hook(input(bot, command, cwd), "t", signal)) as HookOutput).hookSpecificOutput?.permissionDecisionReason;
}

async function publicWrites(bot: string, command: string, cwd = PRIVATE): Promise<string | undefined> {
  const hook = (denyPublicRepo as (...args: unknown[]) => ReturnType<typeof denyPublicRepo>)(policy, github, visibility, remotes);
  return ((await hook(input(bot, command, cwd), "t", signal)) as HookOutput).hookSpecificOutput?.permissionDecisionReason;
}

const pushReason = (command: string, cwd = PRIVATE) => publicPushViolation(command, cwd, visibility, remotes, github.ownRepos);

const numbered = (commands: string[]) => commands.map((command, i) => [i + 1, command] as const);

describe("push の宛先が決まらない形", () => {
  const stopped = [
    `d=${OWN}; git -C "$d" push origin topic`,
    `d=${OWN}; cd "$d" && git push origin topic`,
    `git -C "$(printf %s ${OWN})" push origin topic`,
    `env -C "$d" git push origin topic`,
    `for d in ${OWN}; do cd "$d"; git push origin topic; done`,
    `if true; then cd "$d"; fi; git push origin topic`,
    `builtin cd "$d" && git push origin topic`,
    `nice git -C ${OWN} push origin topic`,
    `git push "$url" topic`,
    `git push --repo="$url"`,
    `git -C ${EMPTY} push origin topic`,
    `git -C ${LOCAL} push origin topic`,
    "git push elsewhere topic",
    "git push https://github.com/alice/gone.git topic",
    "git submodule foreach 'git push origin topic'",
    "git -c alias.p=push p origin topic",
    'git "$sub" origin topic',
    "gh repo sync alice/open",
    "gh repo sync alice/cos-app",
    'gh repo sync "$repo"',
  ];
  test.each(numbered(stopped))("止める %d", async (_, command) => expect(await pushReason(command)).toBeString());

  const allowed = [
    "git push",
    "git push -u origin topic",
    `git -C ${PRIVATE} push origin topic`,
    `cd ${PRIVATE} && git add . && git commit -m '直す' && git push origin topic`,
    `git push origin "$branch"`,
    "git push https://github.com/alice/closed.git topic",
    "grep -rn 'git push' .",
    "echo git push",
    "git commit -m 'git push の説明を直す'",
    "cat <<'EOF' > note.md\ncd \"$d\"\ngit push\nEOF",
    "gh repo sync alice/closed",
    "gh repo sync",
  ];
  test.each(numbered(allowed))("通す %d", async (_, command) => expect(await pushReason(command)).toBeUndefined());
});

describe("API での書き込み", () => {
  const stopped = [
    "gh api -X POST repos/alice/open/issues -f title=x",
    "gh api repos/alice/open/issues/1/comments -f body=x",
    "gh api -XPOST repos/alice/open/issues",
    "gh api repos/alice/open -X PATCH -fdescription=x",
    "gh api repos/someone/lib/issues --input body.json",
    "gh api https://api.github.com/repos/alice/open/issues -f title=x",
    "gh api repos/alice/gone/issues -f title=x",
    'gh api "repos/$repo/issues" -f title=x',
    "gh api 'repos/{owner}/{repo}/issues' -f title=x",
    "gh api repositories/1/issues -f title=x",
    'gh api "$endpoint" -f title=x',
    "gh api graphql -f query='mutation { addComment(input: {}) { clientMutationId } }'",
    'gh api graphql -f query="$query"',
    "nice gh api -X POST repos/alice/open/issues",
    "for n in 1; do gh api repos/alice/open/issues/$n -X PATCH -f state=closed; done",
    `curl -d '{"title":"x"}' https://api.github.com/repos/alice/open/issues`,
    "curl -XDELETE https://api.github.com/repos/alice/open/git/refs/heads/x",
    "curl --json '{}' https://api.github.com/repos/alice/open/issues",
    "curl -sT a.txt https://uploads.github.com/repos/alice/open/releases/1/assets",
    'curl -X POST -d x -H "Authorization: Bearer $(gh auth token)" "$url"',
  ];
  for (const bot of [OTHER, BUILDER]) test.each(numbered(stopped))(`${bot} を止める %d`, async (_, command) => expect(await publicWrites(bot, command)).toBeString());

  const allowed = [
    "gh api repos/alice/open/contents --jq '.[].name'",
    "gh api -H 'Accept: application/vnd.github.raw' repos/alice/open/contents/README.md",
    "gh api --method GET search/issues -f q='author:alice is:pr' -f per_page=100 --jq '.total_count'",
    "gh api repos/alice/closed/issues -f title=x",
    "gh api graphql -f query='query($owner: String!) { repositoryOwner(login: $owner) { login } }' -f owner=alice",
    "gh api -X POST user/repos -f name=x -F private=true",
    "curl -sf https://api.github.com/repos/alice/open",
    "curl -d '{}' https://api.github.com/repos/alice/closed/issues",
    "curl -d x http://localhost:3000/hook",
    'curl -d x "$url"',
  ];
  test.each(numbered(allowed))("通す %d", async (_, command) => expect(await publicWrites(OTHER, command)).toBeUndefined());
});

const OUTSIDER_POSTS: [string, string?][] = [
  ['gh issue create -R alice/open --title x --body "$body"'],
  ["gh issue create -R alice/open --title x --body 'Refs alice/closed#1'"],
  ["gh issue new -R alice/open -t x -b 'Refs alice/closed#1'"],
  ["gh pr comment 1 -R alice/open --body 'me@private.example'"],
  ["gh issue create -R someone/lib -t x -b y"],
  ["gh issue create --title x --body y", PUBLIC],
  ["gh issue create --title x --body y", EMPTY],
  [`cd ${PUBLIC} && gh issue comment 1 --body 'Refs alice/closed#1'`],
  ['cd "$d" && gh issue comment 1 --body x'],
  ["gh -R alice/open issue create -t x -b 'Refs alice/closed#1'"],
  ["gh issue comment https://github.com/alice/open/issues/1 -R alice/closed --body x"],
  ['gh issue comment "$url" -R alice/closed --body x'],
  ["gh pr create -dRalice/open -t x -b y"],
  ["gh issue comment 1 -R alice/closed -R alice/open -b 'Refs alice/closed#1'"],
  ["GH_REPO=alice/open gh issue create -t x -b y"],
  ["for n in 1; do gh issue comment $n -R alice/open --body x; done"],
];

describe("実装の役でない bot の issue と PR", () => {
  test.each(OUTSIDER_POSTS.map(([command, cwd], i) => [i + 1, command, cwd ?? PRIVATE] as const))("止める %d", async (_, command, cwd) => expect(await authority(OTHER, command, cwd)).toBeString());

  const allowed: [string, string?][] = [
    ['gh issue create -R alice/closed --title x --body "$body"'],
    ["gh pr create -R alice/closed --reviewer bob -t x -b 'https://github.com/alice/open/issues/1'"],
    ["gh issue comment 1 --body x"],
    ["gh issue create -R alice/open --title x --body y"],
    ["gh issue view 1 -R alice/open"],
    ["echo gh issue create -R alice/open"],
    ["cat <<'EOF' > note.md\ngh issue create -R alice/open -t x -b \"$body\"\nEOF"],
  ];
  test.each(allowed.map(([command, cwd], i) => [i + 1, command, cwd ?? PRIVATE] as const))("通す %d", async (_, command, cwd) => expect(await authority(OTHER, command, cwd)).toBeUndefined());
});

describe("予約語や別のコマンドの後ろに書いた形", () => {
  const merge = `gh pr merge 1 -R alice/closed --squash --match-head-commit ${"a".repeat(40)}`;
  const merges = [`for n in 1; do ${merge}; done`, `if true; then ${merge}; fi`, `env -C /tmp ${merge}`, `nice ${merge}`];
  test.each(numbered(merges))("マージを止める %d", async (_, command) => expect(await authority(OTHER, command)).toBeString());

  const built = [
    "for n in 1; do git push origin main; done",
    "nice git push origin main",
    "for n in 1; do gh issue comment $n -R alice/open --body x; done",
    "nice gh issue create -R someone/lib -t x -b y",
    "for n in 1; do gh repo create alice/x --private; done",
    "nice gh repo create alice/x --private",
  ];
  test.each(numbered(built))("実装の役の条件を掛ける %d", async (_, command) => expect(await authority(BUILDER, command)).toBeString());
});

describe("リポジトリの作成の文字列", () => {
  const read = [
    "grep -rn 'gh repo create' src",
    "rg 'gh repo create --public' docs",
    "echo 'gh repo create alice/x --public'",
    "git log --grep 'gh repo create' --oneline",
    "cat notes.md | grep 'gh repo create' | head -5",
    "gh search issues 'gh repo create' 2>/dev/null",
    "grep -c 'gh repo edit --visibility public' README.md",
  ];
  test.each(numbered(read))("読むだけの形は通す %d", (_, command) => expect(publicRepoViolation(command)).toBeUndefined());

  const make = "gh repo create alice/x --public";
  const runs = [
    `echo '${make}' | sh`,
    `echo '${make}' | bash`,
    `printf '%s' '${make}' | zsh`,
    `echo '${make}' | xargs -I{} sh -c '{}'`,
    `eval "${make}"`,
    `source <(echo '${make}')`,
    `sh -c '${make}'`,
    `find . -maxdepth 0 -exec ${make} \\;`,
    `rg --pre 'sh' '${make}'`,
    `awk 'BEGIN { system("${make}") }'`,
    `bash <<'EOF'\n${make}\nEOF`,
    `c='${make}'; $c`,
    `echo "$(${make})"`,
    `echo \`${make}\``,
    `echo ok\n${make}`,
    `echo ok; ${make}`,
    `echo ok && ${make}`,
    `echo '${make}' > run.sh`,
    "gh repo new alice/x --public",
    "gh repo new alice/x",
  ];
  test.each(numbered(runs))("実行できる形は止める %d", (_, command) => expect(publicRepoViolation(command)).toBeString());
});

describe("本文の始まりに見える文字列の後ろ", () => {
  const hidden = ["echo \"<<'X'\"", "true # <<'X'", "echo \"\ncat <<'X'\n\""];
  test.each(numbered(hidden))("API の書き込みを読み落とさない %d", async (_, head) => expect(await publicWrites(OTHER, `${head}\ngh api -X POST repos/alice/open/issues`)).toBeString());
  test("本文の後ろの行は読む", async () => expect(await publicWrites(OTHER, "cat <<'X' > note.md\nmemo\nX\ngh api -X POST repos/alice/open/issues")).toBeString());
});

describe("波括弧の中と、波括弧に挟まれた行", () => {
  const merge = `gh pr merge 1 -R alice/closed --squash --match-head-commit ${"a".repeat(40)}`;
  const wraps: [string, (command: string) => string][] = [
    ["置換", (command) => `echo \${x:-$(${command})}`],
    ["バッククォート", (command) => `echo \${x:-\`${command}\`}`],
    ["コメント", (command) => `# \${\n${command}\n# }`],
  ];
  test.each(wraps)("マージを止める %s", async (_, wrap) => expect(await authority(OTHER, wrap(merge))).toBeString());
  test.each(wraps)("作成に実装の役の条件を掛ける %s", async (_, wrap) => expect(await authority(BUILDER, wrap("gh repo create alice/x --private"))).toBeString());
  test.each(wraps)("push に実装の役の条件を掛ける %s", async (_, wrap) => expect(await authority(BUILDER, wrap("git push origin main"))).toBeString());
  test.each(wraps)("issue に実装の役の条件を掛ける %s", async (_, wrap) => expect(await authority(BUILDER, wrap("gh issue create -R someone/lib -t x -b y"))).toBeString());
  test.each(wraps)("API の書き込みを止める %s", async (_, wrap) => expect(await publicWrites(OTHER, wrap("gh api -X POST repos/alice/open/issues"))).toBeString());
  test.each(wraps)("push を止める %s", async (_, wrap) => expect(await pushReason(wrap("git -C \"$d\" push origin topic"))).toBeString());
  test("予約語の後ろの cd を読んでも、読まないときの宛先を残す", async () => expect(await authority(BUILDER, `if false; then cd ${PRIVATE}; fi; git push origin topic`, PUBLIC)).toBeString());
});

describe("本文とみなす形", () => {
  const api = "gh api -X POST repos/alice/open/issues";
  const executed = [`cat <<'X' > a\\\n; ${api}\nX`, `cat <<'X'\r\nX\r\n${api}\nX`, `cat <<'X'\u00a0\n${api}\nX`];
  test.each(numbered(executed))("実行される行を読み落とさない %d", async (_, command) => expect(await publicWrites(OTHER, command)).toBeString());
});

describe("引用符の無い波括弧", () => {
  test.each(numbered(["git -C ${d} push origin topic", "cd ${d} && git push origin topic", "git push ${url} topic"]))("push を止める %d", async (_, command) => expect(await pushReason(command)).toBeString());
  const api = ["gh api repos/${repo}/issues -f title=x", "gh api repos/{owner}/{repo}/issues -f title=x", "gh api repos/alice/{closed,open}/issues -f title=x", "curl -d x https://api.github.com/repos/${repo}/issues"];
  test.each(numbered(api))("API の書き込みを止める %d", async (_, command) => expect(await publicWrites(OTHER, command)).toBeString());
  test("issue の宛先を読み落とさない", async () => expect(await authority(OTHER, "gh issue create ${flags} -R alice/closed -t x -b y")).toBeString());
  test("まとまりの括弧は区切りのまま", async () => expect(await pushReason("{ git status; git push; }")).toBeUndefined());
});

describe("読むだけの hook と並べたとき", () => {
  const agentsRoot = dirOf("app");
  const config: Config = {
    ...loadConfig({ home: dirOf("home"), space: dirOf("space"), settingsFile: join(root, "config.json"), agentsRoot }),
    github,
    camHome: undefined,
    tracker: undefined,
    bashGuard: undefined,
  };
  copyDefaults(join(ROOT, ".claude", "agents"), config.agentsDir);
  const FENCED_READER = "progress";
  const FENCED_MANAGER = "bot-maker";
  const UNFENCED_MANAGER = "dev-manager";
  writeFileSync(config.settingsFile, JSON.stringify({ bots: { [FENCED_READER]: { access: "fenced" }, [FENCED_MANAGER]: { access: "fenced" } } }));

  async function reasons(bot: string, command: string, cwd: string): Promise<string[]> {
    const options = sessionOptions(config, "/bin/false", { bot, id: "b-1", policy: currentPolicy(config) });
    const found: string[] = [];
    for (const { matcher, hooks } of options.hooks!.PreToolUse!) {
      if (matcher !== undefined && !new RegExp(`^(${matcher})$`).test("Bash")) continue;
      for (const hook of hooks) {
        const reason = ((await hook(input(bot, command, cwd), "t", signal)) as HookOutput).hookSpecificOutput?.permissionDecisionReason;
        if (reason) found.push(reason);
      }
    }
    return found.filter((reason) => !reason.includes("署名の鍵"));
  }

  const elsewhere = ["gh issue create -R someone/lib --title x --body x", "gh issue edit 1 -R someone/lib --title x"];
  for (const bot of [FENCED_READER, FENCED_MANAGER]) {
    test.each(numbered(elsewhere))(`${bot} には読むだけの bot の文だけを返す %d`, async (_, command) => {
      expect(await reasons(bot, command, PRIVATE)).toEqual([expect.stringContaining("は読むだけの bot です")]);
    });
    test.each(OUTSIDER_POSTS.map(([command, cwd], i) => [i + 1, command, cwd ?? PRIVATE] as const))(`${bot} の投稿は読むだけの hook が断る %d`, async (_, command, cwd) => {
      expect(await reasons(bot, command, cwd)).toContainEqual(expect.stringContaining("は読むだけの bot です"));
    });
  }
  const refusedBeforeLookup = ['gh issue edit "$n" -R someone/lib --title x', 'gh issue comment "$url" -R someone/lib --body x'];
  test.each(numbered(refusedBeforeLookup))("読むだけの hook が並ばない bot には投稿の条件で断る %d", async (_, command) => {
    expect(await reasons(UNFENCED_MANAGER, command, PRIVATE)).toEqual([expect.stringContaining("の対象は番号で書いてください")]);
  });
});
