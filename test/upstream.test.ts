import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Approvals } from "../src/server/approvals.ts";
import { guardAuthority } from "../src/server/authority.ts";
import { denyDevWorker } from "../src/server/devguard.ts";
import { denyPublicRepo } from "../src/server/publicguard.ts";
import { lookRepo } from "../src/server/repolookup.ts";
import { realWorld, type Outgoing, type RepoFacts, type World } from "../src/server/world.ts";
import { github, NOREPLY, policy, signal, SPACE, type HookOutput } from "./support.ts";

// 他の人の public な OSS に、持ち主の fork から PR を出す仕事で、通す操作と止め続ける操作。

const facts = (nameWithOwner: string, more: Partial<RepoFacts> = {}): RepoFacts => ({ nameWithOwner, visibility: "PUBLIC", isFork: false, defaultBranch: "main", ...more });
const REPOS: Record<string, RepoFacts> = {
  "up/lib": facts("up/lib"),
  "up/secret": facts("up/secret", { visibility: "PRIVATE" }),
  "alice/lib": facts("alice/lib", { isFork: true, parent: "up/lib" }),
  "alice/inner": facts("alice/inner", { isFork: true, visibility: "PRIVATE", parent: "up/secret" }),
  "alice/orphan": facts("alice/orphan", { isFork: true, parent: "up/secret" }),
  "alice/app": facts("alice/app", { visibility: "PRIVATE" }),
  "alice/hidden": facts("alice/hidden", { visibility: "PRIVATE" }),
  "alice/.github": facts("alice/.github"),
};
const AUTHORS: Record<string, string> = { "3": "alice", "4": "mallory" };
const FORK = "https://github.com/alice/lib.git";
const UPSTREAM = "https://github.com/up/lib.git";
const BODY = "/tmp/body.md";

type Setup = { unfenced?: boolean; github?: typeof github; url?: string; remotes?: { name: string; url: string }[]; outgoing?: Partial<Outgoing>; body?: string; known?: string[][]; byRest?: string[]; unreadable?: string[]; outsiders?: boolean };

const world = (setup: Setup): World =>
  ({
    github: setup.github ?? github,
    home: "/nonexistent",
    projectsDir: "/w",
    repo: async (repo: string) => REPOS[repo.toLowerCase()],
    look: async (repo: string) => {
      const found = REPOS[repo.toLowerCase()];
      if (setup.unreadable?.includes(repo)) return { explain: async () => "回数制限です", last: found };
      return { facts: found, byRest: setup.byRest?.includes(repo) || undefined };
    },
    git: async (_dir: string, args: string[]) => {
      if (args[0] === "for-each-ref") return { out: `${args.at(-1)} `, code: 0 };
      if (args[0] === "rev-parse") return { out: `refs/heads/${args.at(-1)}`, code: 0 };
      return { out: "", code: 1 };
    },
    view: async (_kind: string, _repo: string, number: string) => ({
      author: { login: AUTHORS[number] ?? (["5", "6", "7"].includes(number) ? "alice" : "mallory") },
      comments: [{ author: { login: number === "5" ? "mallory" : "alice" } }],
      reviews: [{ author: { login: number === "7" ? "mallory" : "alice" } }],
      isCrossRepository: number === "6",
    }),
    authors: async () => (setup.outsiders ? ["alice", "mallory"] : ["alice"]),
    pushUrls: async () => [setup.url ?? FORK],
    remotes: async () => setup.remotes ?? [{ name: "origin", url: FORK }, { name: "upstream", url: UPSTREAM }, { name: "private", url: "https://github.com/alice/hidden.git" }],
    outgoing: async (_dir: string, _remote: string, _branch: string, known: string[] = []) => {
      setup.known?.push(known);
      return { emails: [NOREPLY], files: ["README.md"], text: "+ 直し", ...setup.outgoing };
    },
    exists: (path: string) => path === BODY,
    read: () => setup.body ?? "Fixes the bug.",
  }) as unknown as World;

async function reasonFor(command: string, setup: Setup = {}, bot = "implementer"): Promise<string | undefined> {
  const hooks = [
    denyPublicRepo(policy, github),
    guardAuthority(policy, SPACE, new Approvals(join(mkdtempSync(join(tmpdir(), "cos-upstream-")), "a")), world(setup)),
    ...(setup.unfenced ? [] : [denyDevWorker(policy, SPACE, "/w")]),
  ];
  const input = { hook_event_name: "PreToolUse", cwd: "/tmp", agent_id: "a", agent_type: bot, tool_name: "Bash", tool_input: { command } } as never;
  for (const hook of hooks) {
    const output = ((await hook(input, "t", signal)) as HookOutput).hookSpecificOutput;
    if (output?.permissionDecision === "deny") return output.permissionDecisionReason;
  }
  return undefined;
}

const PUSH = "git -C /w/lib.wt/fix push -u origin 12-fix";
const CREATE = `gh pr create -R up/lib --head alice:12-fix --title "Fix the bug" --body-file ${BODY}`;
const REPLY = "gh api repos/up/lib/pulls/3/comments/99/replies";

describe("上流への貢献で通す操作", () => {
  const allowed = [
    PUSH,
    CREATE,
    `${CREATE} --draft --base main`,
    "gh pr edit 3 -R up/lib --title Better",
    `gh pr edit 3 -R up/lib --body-file ${BODY}`,
    "gh pr comment 3 -R up/lib --body Thanks",
    "gh pr comment 3 -R up/lib --body Thanks --edit-last",
    "gh issue comment 5 -R up/lib --body Thanks",
    `${REPLY} -f body=Done`,
    `${REPLY} -X POST -F body=@${BODY}`,
    `gh api --method=POST /repos/up/lib/pulls/3/comments/99/replies --raw-field body=Done --jq .id`,
    "gh api repos/up/lib/issues/3/comments",
    "gh api 'repos/up/lib/pulls?state=open' --jq '.[].title'",
    "gh api --method GET search/issues -f q='repo:up/lib is:pr'",
    "gh pr view 3 -R up/lib --json comments,reviews,statusCheckRollup --jq .",
    "gh pr list -R up/lib",
    "gh pr diff 4 -R up/lib",
    "curl -s https://api.github.com/repos/up/lib/issues/3/comments",
    "curl -sG https://api.github.com/repos/up/lib/issues --data-urlencode state=open",
  ];
  test.each(allowed)("通す: %s", async (command) => expect(await reasonFor(command)).toBeUndefined());

  test("fork への push の確認では、上流を指す remote の分だけを除く", async () => {
    const known: string[][] = [];
    expect(await reasonFor(PUSH, { known })).toBeUndefined();
    expect(known).toEqual([["upstream"]]);
  });
});

describe("GraphQL で調べられないときの fork への push", () => {
  test("REST で親まで調べられれば通す", async () => expect(await reasonFor(PUSH, { byRest: ["alice/lib", "up/lib"] })).toBeUndefined());
  test("fork が調べられなくても、親を調べられれば通す", async () => expect(await reasonFor(PUSH, { unreadable: ["alice/lib"] })).toBeUndefined());
  test("親を調べられなければ、前に調べた値があっても止める", async () => expect(await reasonFor(PUSH, { unreadable: ["up/lib"] })).toContain("調べられないので"));
});

describe("上流への貢献でも止める操作", () => {
  const stopped: [string, string, Setup, string][] = [
    ["上流への直接の push", "git -C /w push -u upstream 12-fix", { url: UPSTREAM }, "alice のリポジトリではありません"],
    ["fork の既定のブランチ", "git -C /w push origin main", {}, "既定のブランチ"],
    ["refs/heads/ を付けた既定のブランチ", "git -C /w push origin refs/heads/main", {}, "既定のブランチ"],
    ["heads/ を付けた既定のブランチ", "git -C /w push origin heads/main", {}, "既定のブランチ"],
    ["行き先を指定した push", "git -C /w push origin 12-fix:main", {}, "名前をそのまま"],
    ["HEAD の push", "git -C /w push origin HEAD", {}, "名前をそのまま"],
    ["ブランチの無い push", "git -C /w push origin", {}, "名前をそのまま"],
    ["+ の強制の push", "git -C /w push origin +12-fix", {}, "名前をそのまま"],
    ["強制の push", "git -C /w push --force origin 12-fix", {}, "--force"],
    ["-f の push", "git -C /w push -f origin 12-fix", {}, "-f"],
    ["ブランチの削除", "git -C /w push origin --delete 12-fix", {}, "--delete"],
    ["まとめて送る push", "git -C /w push --mirror origin", {}, "--mirror"],
    ["上流を指す remote が無い", PUSH, { remotes: [{ name: "origin", url: FORK }] }, "remote add upstream"],
    ["private な repo の fork への push", PUSH, { url: "https://github.com/alice/inner.git" }, "確かめられない fork"],
    ["上流が private な fork への push", PUSH, { url: "https://github.com/alice/orphan.git" }, "確かめられない fork"],
    ["fork への push の主のメール", PUSH, { outgoing: { emails: ["me@example.com"] } }, "me@example.com"],
    ["fork への push の private の番号", PUSH, { outgoing: { text: "+ alice/hidden#4" } }, "alice/hidden の番号"],
    ["上流への issue の作成", "gh issue create -R up/lib --title x --body y", {}, "PR の作成と更新、PR と issue へのコメントだけ"],
    ["上流の issue の書き換え", "gh issue edit 5 -R up/lib --body y", {}, "コメントだけ"],
    ["ほかの人の PR の書き換え", "gh pr edit 4 -R up/lib --title x", {}, "alice の PR ではありません"],
    ["番号の無い PR の書き換え", "gh pr edit -R up/lib --title x", {}, "番号"],
    ["上流の PR へのラベル", "gh pr edit 3 -R up/lib --add-label bug", {}, "指定できません"],
    ["head の無い PR", "gh pr create -R up/lib --title x --body y", {}, "--head alice:"],
    ["ほかの人の fork からの PR", "gh pr create -R up/lib --head mallory:12-fix --title x --body y", {}, "--head alice:"],
    ["--fill の PR", "gh pr create -R up/lib --head alice:12-fix --fill", {}, "fill は指定できません"],
    ["private な他人の repo への PR", "gh pr create -R up/secret --head alice:12-fix --title x --body y", {}, "public ではない"],
    ["private な他人の repo へのコメント", "gh pr comment 3 -R up/secret --body x", {}, "public ではない"],
    ["private な他人の repo への返事", "gh api repos/up/secret/pulls/3/comments/9/replies -f body=x", {}, "public ではない"],
    ["PR の本文の private の番号", CREATE, { body: "see alice/hidden#9" }, "alice/hidden の番号"],
    ["コメントの鍵の形", `gh pr comment 3 -R up/lib --body ghp_${"a".repeat(36)}`, {}, "鍵の形"],
    ["返事の private の番号", `${REPLY} -f body='alice/hidden#9'`, {}, "alice/hidden の番号"],
    ["返事のファイルの本人のメール", `${REPLY} -F body=@${BODY}`, { body: "someone@private.example" }, "privatePatterns"],
    ["まだ無い返事のファイル", `${REPLY} -F body=@/tmp/none.md`, {}, "読み込めません"],
    ["つないだ返事", `cd /tmp && ${REPLY} -f body=x`, {}, "単独のコマンド"],
    ["上流でのマージ", `gh pr merge 3 -R up/lib --squash --match-head-commit ${"a".repeat(40)} --author-email ${NOREPLY}`, {}, "マージするのは"],
    ["API でのマージ", "gh api -X PUT repos/up/lib/pulls/3/merge", {}, "マージするのは"],
    ["API での issue の作成", "gh api repos/up/lib/issues -f title=x", {}, "返事だけ"],
    ["API でのコメント", "gh api repos/up/lib/issues/3/comments -f body=x", {}, "返事だけ"],
    ["API での PR の書き換え", "gh api -X PATCH repos/up/lib/pulls/3 -f title=x", {}, "返事だけ"],
    ["つなげて書いた -XDELETE", "gh api -XDELETE repos/up/lib/issues/comments/9", {}, "返事だけ"],
    ["-i とつなげた -X", "gh api -iX POST repos/up/lib/issues", { unfenced: true }, "返事だけ"],
    ["-i とつなげた -f", "gh api -if title=x repos/up/lib/issues", { unfenced: true }, "返事だけ"],
    ["持ち主が設定に無いときの上流への投稿", "gh pr comment 3 -R up/lib --body x", { github: { ...github, owner: undefined, commitEmail: undefined, trusted: [] } }, "github.owner と github.commitEmail"],
    ["URL で書いた行き先","gh api https://api.github.com/repos/up/lib/issues -f title=x", {}, "返事だけ"],
    ["返事の行き先への別の項目", `${REPLY} -f body=x -f path=y`, {}, "返事だけ"],
    ["for の中の API の書き込み", "for n in 1; do gh api repos/up/lib/issues/$n/comments -f body=x; done", {}, "引用符で囲む"],
    ["書き換えた変数の宛先", "r=alice; read r; gh api repos/$r/app/issues -f title=x", { unfenced: true }, "引用符で囲む"],
    ["宛先が全部変数", 'gh api "$E" -f title=x', { unfenced: true }, "返事だけ"],
    ["if の中の API の書き込み", "if true; then gh api repos/up/lib/issues -f title=x; fi", { unfenced: true }, "返事だけ"],
    ["graphql の書き込み", "gh api graphql -f query='mutation { addStar(input: {}) { clientMutationId } }'", {}, "mutation"],
    ["ファイルから読む graphql", "gh api graphql -F query=@/tmp/q", {}, "mutation"],
    ["--input の graphql", "gh api graphql --input /tmp/q", {}, "mutation"],
    ["curl の POST", "curl -X POST https://api.github.com/repos/up/lib/issues", {}, "返事だけ"],
    ["curl の -d", `curl -s https://api.github.com/repos/up/lib/issues/3/comments -d '{"body":"x"}'`, {}, "返事だけ"],
    ["curl の graphql", "curl -sXPOST https://api.github.com/graphql", {}, "graphql"],
  ];
  test.each(stopped)("止める: %s", async (_, command, setup, phrase) => expect(await reasonFor(command, setup)).toContain(phrase));

  test.each(["progress", "dev-manager", "verifier"])("%s は、上流のレビューのコメントへの返事もできない", async (bot) => {
    expect(await reasonFor(`${REPLY} -f body=x`, {}, bot)).toBeDefined();
  });

  test("持ち主が設定に無ければ、API でも書けない", async () => {
    const nobody = { ...github, owner: undefined, commitEmail: undefined, trusted: [] };
    expect(await reasonFor(`${REPLY} -f body=x`, { github: nobody })).toContain("github.owner");
    expect(await reasonFor("gh api repos/up/lib/issues -f title=x", { github: nobody }, "progress")).toBeDefined();
  });
});

// gh は宛先を書いたまま送るので、決まった形でない書き込みと graphql は、どこに届くかを判定せずに止める。
describe("宛先の書き方を変えた API の書き込みと graphql", () => {
  const MUTATE = "-F query=@/tmp/m.graphql";
  const graphql = [
    "'graphql?a=1'", "graphql/", "/graphql/", "//graphql", "'graphql#x'", "GraphQL", "./graphql", "x/../graphql", "graph%71l", "%2Fgraphql",
    "https://api.github.com/graphql/", "https://API.GITHUB.COM/GraphQL", "https://api.github.com//graphql", "https://api.github.com:443/graphql", "http://api.github.com/graphql", "$'graphql'",
  ];
  test.each(graphql)("ファイルから読む query を止める: %s", async (endpoint) => expect(await reasonFor(`gh api ${endpoint} ${MUTATE}`, { unfenced: true })).toBeDefined());

  const writes = [
    "//repos/up/lib/issues", "./repos/up/lib/issues", "x/../repos/up/lib/issues", "repos//up/lib/issues", "repos/up/lib/./issues", "repos/up/lib/x/../issues",
    "Repos/up/lib/issues", "repos/up/lib/Issues", "repos/up/lib/%69ssues", "repos/up/lib%2Fissues", "repos/up/lib/issues/", "'repos/up/lib/issues#x'", "'repos/up/lib/issues?a=1'",
    "http://api.github.com/repos/up/lib/issues", "https://api.github.com:443/repos/up/lib/issues", "https://api.github.com//repos/up/lib/issues", "repositories/1/issues",
    "repos/up/lib/issues{,}", "repos/up/lib/$p", "$'repos/up/lib/issues'", "$(cat /tmp/e)",
  ];
  test.each(writes)("書き込みを止める: %s", async (endpoint) => expect(await reasonFor(`gh api ${endpoint} -f title=x`, { unfenced: true })).toBeDefined());

  const other: [string, string][] = [
    ["後ろの query がファイル", "gh api graphql -f query='query { viewer { login } }' -F query=@/tmp/m.graphql"],
    ["query の中の変数", 'gh api graphql -f query="query { viewer { login } } $M"'],
    ["波括弧で足した指定", "gh api graphql -f query='query { viewer { login } }' {-F,query=@/tmp/m.graphql}"],
    ["xargs で足した指定", "cat /tmp/a | xargs gh api graphql -f query='query { viewer { login } }'"],
    ["bash -c の中の変数", `bash -c 'gh api graphql -f query="query { viewer { login } } $M"'`],
    ["バッククォートで足した指定", "gh api repos/up/lib/issues `echo -f title=x`"],
    ["宛先の後ろのコマンド置換", "gh api repos/up/lib/issues$(echo ' -f title=x')"],
    ["api の前に書いた指定", "gh -f title=x api repos/up/lib/issues"],
    ["api の前に書いた method", "gh -X DELETE api repos/up/lib/issues/comments/9"],
    ["curl の graphql の GET", "curl -G https://api.github.com/graphql -d query=mutation"],
    ["2>&1 の後ろの指定", "gh api repos/up/lib/issues 2>&1 -f title=x"],
    ["&> の後ろの指定", "gh api repos/up/lib/issues &>/tmp/o -f title=x"],
    [">| の後ろの指定", "gh api repos/up/lib/issues >|/tmp/o -f title=x"],
    ["xargs で足した宛先", "cat /tmp/a | xargs gh api -f title=x"],
    ["変数で足した指定", "gh api repos/up/lib/issues $FLAGS"],
    ["GET を POST に読み替えるヘッダー", "gh api -X GET repos/up/lib/issues -H 'X-HTTP-Method-Override: POST'"],
    ["curl の大文字の宛先", "curl -d x https://api.github.com/REPOS/up/lib/ISSUES"],
    ["curl の大文字の graphql", "curl -d x https://api.github.com/GraphQL"],
    ["curl の .. を挟んだ graphql", "curl -d x https://api.github.com/x/../graphql"],
    ["curl の // の宛先", "curl -d x https://api.github.com//repos/up/lib/issues"],
    ["curl の port 付きの宛先", "curl -d x https://api.github.com:443/repos/up/lib/issues"],
    ["curl の % の宛先", "curl -d x https://api.github.com/repos/up/lib/%69ssues"],
    ["curl の変数の宛先", "curl -d x https://api.github.com/$E"],
    ["curl の2つ目の URL", "curl -d x https://api.github.com/user https://api.github.com/repos/up/lib/issues"],
    ["curl の後ろの -X", "curl -X GET -X POST https://api.github.com/repos/up/lib/issues"],
    ["curl の省いた長い指定", "curl --dat x https://api.github.com/repos/up/lib/issues"],
    ["curl の設定ファイル", "curl -K /tmp/c https://api.github.com/repos/up/lib/issues"],
    ["curl の G を含む本文", "curl -dG=1 https://api.github.com/repos/up/lib/issues"],
    ["wget の省いた長い指定", "wget --post-d x https://api.github.com/repos/up/lib/issues"],
    ["持ち主の . で始まる public なリポジトリへのコメント", "gh pr comment 3 -R alice/.github --body x"],
    ["持ち主の . で始まるリポジトリへの返事", "gh api repos/alice/.github/pulls/3/comments/9/replies -f body=x"],
  ];
  test.each(other)("止める: %s", async (_, command) => expect(await reasonFor(command, { unfenced: true })).toBeDefined());

  const allowed = [
    "gh api repos/alice/app/issues -f title=x > /tmp/out.json",
    "gh api repos/alice/app/issues -f title=x 2>&1",
    "gh api -X POST 'repos/alice/app/issues/3/labels' -f 'labels[]=good first'",
    "gh api -X DELETE repos/alice/app/issues/3/labels/good%20first",
    "gh api '//repos/up/lib/issues'",
    "gh api repos/up/lib/contents/a%20b.md",
    "curl -sSL -H 'Accept: application/vnd.github+json' -o /tmp/o.json https://api.github.com/repos/up/lib/issues",
    "curl -sfL --max-time 10 https://api.github.com/repos/up/lib/pulls/3",
    "wget -qO- https://api.github.com/repos/up/lib/issues",
  ];
  test.each(allowed)("通す: %s", async (command) => expect(await reasonFor(command, { unfenced: true })).toBeUndefined());
});

describe("シェルが引数を作り変える形の gh api と curl は、読みか書きかを見る前に止める", () => {
  const shaped = [
    "gh api graphql -f query='{viewer{login}}' -F*",
    "gh api graphql --inpu*",
    "gh api graphql -f query='{viewer{login}}' -?query=@m",
    "gh api repos/up/lib/issues -?title=x",
    "gh api repos/up/lib/issues -F*",
    "gh api repos/up/lib/issues --inpu*",
    "gh api repos/up/lib/issues -[f]title=x",
    "gh api repos/up/lib/issues -{f,F}title=x",
    "gh api repos/up/lib/issues {-f,'title=a b'}",
    "gh api repos/up/lib/issues ~/x",
    "gh api repos/up/lib/issues =ls",
    "gh api repos/up/lib/issues <->",
    "gh api repos/up/lib/issues $FLAGS",
    'gh api repos/up/lib/issues "$@"',
    'gh api repos/up/lib/issues "${a[@]}"',
    "gh ap? repos/up/lib/issues -f title=x",
    "gh {api,repos/up/lib/issues,-ftitle=x}",
    "cat /tmp/a | xargs gh api repos/up/lib/issues",
    "bash -c 'gh api repos/up/lib/issues -?title=x'",
    "eval 'gh api repos/up/lib/issues -?title=x'",
    "curl -s https://api.github.com/repos/up/lib/issues -?",
    "curl -d x https://api.github.{com,com}/repos/up/lib/issues",
    "curl -s https://example.invalid/*",
  ];
  test.each(shaped)("止める: %s", async (command) => expect(await reasonFor(command, { unfenced: true })).toContain("形を直す: 引用符で囲む"));

  const reads = [
    "gh api -H 'Accept: application/vnd.github.raw' repos/up/lib/contents/README.md",
    "gh api repos/up/lib/contents --jq '.[].name'",
    "gh api --method GET search/issues -f q='author:alice is:pr is:merged is:public merged:>=2026-01-01 -user:alice' -f per_page=100 --jq '.total_count, (.items[] | .closed_at + \" \" + .html_url)'",
    "gh api 'repos/up/lib/pulls?state=all&per_page=100'",
    "gh api repos/up/lib/issues/4/comments --paginate",
    "gh api repos/up/lib/pulls/4/reviews -i",
    'for n in 1 2; do gh api "repos/up/lib/issues/$n/comments"; done',
    "gh api repos/up/lib/issues/4 > /tmp/out.json 2>&1",
    "gh api repos/up/lib/issues/4 \\\n  --jq .title | jq -r . 2>/dev/null",
    "curl -s -o /dev/null -w '%{http_code}' https://api.github.com/repos/up/lib",
    "curl -s http://localhost:3000/; echo $?",
    "curl -s -w %{http_code} http://localhost:3000/",
  ];
  test.each(reads)("通す: %s", async (command) => expect(await reasonFor(command, { unfenced: true })).toBeUndefined());
});

describe("graphql は読みも書きも通さない", () => {
  const graphql = [
    "gh api graphql -f query='query { viewer { login } }'",
    "gh api /graphql -f query='query { viewer { login } }'",
    "gh api https://api.github.com/graphql -f query='query { viewer { login } }'",
    "gh api 'graph%71l'",
    "curl -s https://api.github.com/graphql",
  ];
  test.each(graphql)("止める: %s", async (command) => expect(await reasonFor(command, { unfenced: true })).toContain("gh api graphql は使えません"));
});

describe("知らない指定や余りの引数がある呼び出し", () => {
  const stopped = [
    "gh api repos/up/lib/issues --unknown",
    "gh api repos/up/lib repos/up/lib/issues",
    'gh api repos/up/lib/issues "-$X"',
    "gh api --hostname example.invalid repos/alice/app/issues -f title=x",
    "curl -K /tmp/c https://api.github.com/user",
    "curl -X PUT https://api.github.com/repos/alice/app/contents/a https://example.invalid/",
    "wget --post-data x https://api.github.com/repos/alice/app/contents/a",
  ];
  test.each(stopped)("止める: %s", async (command) => expect(await reasonFor(command, { unfenced: true })).toBeDefined());
});

describe("持ち主のリポジトリへの API の書き込みには、持ち主でない人の文の条件を掛け、読みには掛けない", () => {
  const unfenced = { unfenced: true };
  const outsiders = { unfenced: true, outsiders: true };
  const pairs: [string, string, string, Setup][] = [
    ["外の人が開いたスレッド", "gh api repos/alice/app/issues/4/comments -f body=x", "gh api repos/alice/app/issues/4/comments", unfenced],
    ["外の人のコメントがあるスレッド", "gh api repos/alice/app/issues/5/labels -f 'labels[]=a'", "gh api repos/alice/app/issues/5/labels", unfenced],
    ["fork からの PR", "gh api -X PATCH repos/alice/app/pulls/6 -f title=x", "gh api repos/alice/app/pulls/6", unfenced],
    ["外の人のレビューがある PR", "gh api -X PATCH repos/alice/app/pulls/7 -f title=x", "gh api repos/alice/app/pulls/7/reviews", unfenced],
    ["URL で書いた宛先", "gh api https://api.github.com/repos/alice/app/issues/5 -f title=x", "gh api https://api.github.com/repos/alice/app/issues/5", unfenced],
    ["外の人の issue がある一覧", "gh api repos/alice/app/issues -f title=x", "gh api repos/alice/app/issues", outsiders],
    ["外の人の PR がある一覧", "gh api repos/alice/app/pulls -f title=x", "gh api repos/alice/app/pulls", outsiders],
    ["番号の無いコメント", "gh api -X PATCH repos/alice/app/issues/comments/9 -f body=x", "gh api repos/alice/app/issues/comments/9", unfenced],
    ["コミットのコメント", "gh api repos/alice/app/commits/abc/comments -f body=x", "gh api repos/alice/app/commits/abc/comments", unfenced],
    ["通知", "gh api -X PUT notifications", "gh api notifications", unfenced],
    ["横断の issues", "gh api issues -f title=x", "gh api issues", unfenced],
    ["search/issues", "gh api search/issues -f q=x", "gh api --method GET search/issues -f q=x", unfenced],
    ["curl の issue", "curl -d x https://api.github.com/repos/alice/app/issues", "curl -s https://api.github.com/repos/alice/app/issues", unfenced],
    ["curl の PR", "curl -X PATCH -d x https://api.github.com/repos/alice/app/pulls/3", "curl -s https://api.github.com/repos/alice/app/pulls/3", unfenced],
  ];
  test.each(pairs)("%s は、書き込みを止めて読みを通す", async (_, write, read, setup) => {
    expect(await reasonFor(write, setup)).toBeDefined();
    expect(await reasonFor(read, setup)).toBeUndefined();
  });

  const passed = [
    "gh api repos/alice/app/issues/3/comments -f body=x",
    "gh api -X PATCH repos/alice/app/pulls/3 -f title=x",
    "gh api repos/alice/app/issues -f title=x",
    "gh api -X PUT repos/alice/app/contents/a -f message=x",
    "curl -X PUT -d x https://api.github.com/repos/alice/app/contents/a",
    "gh api repos/alice/app/pulls/3/comments/9/replies -f body=x",
  ];
  test.each(passed)("文が持ち主だけなら通す: %s", async (command) => expect(await reasonFor(command, unfenced)).toBeUndefined());

  test("持ち主のリポジトリのレビューの返事にも、同じ条件を掛ける", async () => {
    expect(await reasonFor("gh api repos/alice/app/pulls/3/comments/9/replies -f body=x")).toBeUndefined();
    expect(await reasonFor("gh api repos/alice/app/pulls/5/comments/9/replies -f body=x")).toContain("持ち主でない人が書いた文");
    expect(await reasonFor("gh api repos/alice/app/pulls/6/comments/9/replies -f body=x")).toContain("持ち主でない人が書いた文");
  });
});

describe("引数を読み違えて、書き込みを読みと判定しない", () => {
  const stopped = [
    "gh api repos/up/lib/issues/comments/9 -q '>.' -XDELETE",
    "gh api repos/up/lib/issues/comments/9 -t '<x' --method=DELETE",
    `gh api repos/up/lib/issues -q "'" 2>&1 -f title="'"`,
  ];
  test.each(stopped)("止める: %s", async (command) => expect(await reasonFor(command, { unfenced: true })).toBeDefined());
});

describe("fork への push で出るコミットの数え方", () => {
  const root = mkdtempSync(join(tmpdir(), "cos-fork-"));
  const git = (dir: string, ...args: string[]) => {
    const done = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
    if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  };
  const commit = (dir: string, email: string, file: string) => {
    writeFileSync(join(dir, file), `${file}\n`);
    git(dir, "add", file);
    git(dir, "-c", `user.email=${email}`, "commit", "-qm", file);
  };
  const bare = (name: string) => {
    Bun.spawnSync(["git", "init", "-q", "--bare", "-b", "main", join(root, name)]);
    return join(root, name);
  };
  const real = realWorld({ github, projectsDir: root });

  test("上流の他人のコミットは除き、ほかの remote にだけあるコミットは残す", async () => {
    const [fork, upstream, other] = [bare("fork.git"), bare("upstream.git"), bare("other.git")];
    const dir = join(root, "work");
    Bun.spawnSync(["git", "init", "-q", "-b", "main", dir]);
    for (const [name, url] of [["origin", fork], ["upstream", upstream], ["private", other]] as const) git(dir, "remote", "add", name, url);
    commit(dir, NOREPLY, "seed");
    git(dir, "push", "-q", "origin", "main");
    commit(dir, "stranger@example.com", "theirs");
    git(dir, "push", "-q", "upstream", "main");
    commit(dir, "hidden@example.com", "kept");
    git(dir, "push", "-q", "private", "main");
    git(dir, "checkout", "-qb", "12-fix");
    commit(dir, NOREPLY, "mine");

    expect((await real.remotes!(dir)).map(({ name }) => name).sort()).toEqual(["origin", "private", "upstream"]);
    expect((await real.outgoing(dir, "origin", "12-fix")).emails).toContain("stranger@example.com");
    const outgoing = await real.outgoing(dir, "origin", "12-fix", ["upstream"]);
    expect(outgoing.emails).not.toContain("stranger@example.com");
    expect(outgoing.emails).toContain("hidden@example.com");
    expect(outgoing.files.sort()).toEqual(["kept", "mine"]);
  });
});

describe("gh repo view の読み取り", () => {
  const read = async (parent: unknown) => {
    const exec = async () => ({ out: JSON.stringify({ nameWithOwner: "o/app", visibility: "PUBLIC", isFork: parent !== null, defaultBranchRef: { name: "main" }, parent }), err: "", code: 0 });
    return (await realWorld({ github, projectsDir: "/nonexistent" }, exec).repo("o/app"))?.parent;
  };
  test("fork の親は owner/name にする", async () => expect(await read({ name: "lib", owner: { login: "up" } })).toBe("up/lib"));
  test("fork でなければ親は無い", async () => expect(await read(null)).toBeUndefined());
  test("REST で調べ直しても、fork の親を読む", async () => {
    const rest = JSON.stringify({ full_name: "o/app", visibility: "public", fork: true, default_branch: "main", parent: { full_name: "up/lib" } });
    const exec = async (cmd: string[]) => (cmd[1] === "repo" ? { out: "", err: "boom", code: 1 } : { out: `HTTP/2.0 200 OK\r\n\r\n${rest}`, err: "", code: 0 });
    const found = await lookRepo(exec, "o/app");
    expect("facts" in found && found.facts?.parent).toBe("up/lib");
  });
});
