import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Approvals } from "../src/server/approvals.ts";
import { collectOutgoing, ghFacts, ghReads, ghWords, gitFacts, parseAliases, parsePorcelain, repoOfDestination, type Facts, type GhFacts, type Ref, type Run } from "../src/server/execguard/facts.ts";
import { guardedEnv, installGuard, unguarded } from "../src/server/execguard/install.ts";
import { judge, type Call, type Rules, type Session, type Verdict } from "../src/server/execguard/judge.ts";
import { identify, serveGuard, type Lineage } from "../src/server/execguard/serve.ts";
import { outgoingOf } from "../src/server/outgoing.ts";
import { Permits } from "../src/server/permits.ts";
import { guardRelease } from "../src/server/releaseguard.ts";
import type { PrFacts, World } from "../src/server/world.ts";
import { github, NOREPLY, signal } from "./support.ts";

const scratch = mkdtempSync(join(tmpdir(), "cos-execguard-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const HEAD = "a".repeat(40);
const pr: PrFacts = { state: "OPEN", isDraft: false, author: "alice", crossRepository: false, base: "main", head: HEAD, checks: [], closes: [] };

const visibilities: Record<string, "PUBLIC" | "PRIVATE"> = { "alice/open": "PUBLIC", "alice/closed": "PRIVATE", "other/open": "PUBLIC", "alice/cos-app": "PUBLIC" };

const world = (over: Partial<World> = {}): World => ({
  github,
  home: scratch,
  projectsDir: scratch,
  view: async () => ({ author: { login: "alice" } }),
  authors: async () => ["alice"],
  repo: async (repo) => (visibilities[repo] ? { nameWithOwner: repo, visibility: visibilities[repo], isFork: false, defaultBranch: "main" } : undefined),
  look: async (repo) =>
    repo === "alice/unknown"
      ? { explain: async () => "回数制限です" }
      : { facts: visibilities[repo] ? { nameWithOwner: repo, visibility: visibilities[repo], isFork: false, defaultBranch: "main" } : undefined },
  git: async () => ({ out: "", err: "", code: 1 }),
  pr: async () => pr,
  pushUrls: async () => [],
  outgoing: async () => ({ emails: [], files: [], text: "" }),
  seed: async () => ({ root: scratch, branch: "main", commits: 1, dirty: false, remotes: 0, files: [], text: "" }),
  exists: existsSync,
  read: (path) => readFileSync(path, "utf8"),
  ...over,
});

const approvals = (head?: string) => ({ head: () => head, problem: undefined }) as unknown as Approvals;

const rules = (over: Partial<Rules> = {}): Rules => ({
  implements: (bot) => bot === "implementer",
  verifies: (bot) => bot === "verifier",
  mergers: () => ["manager"],
  ownRepos: ["alice/cos-app"],
  visibility: async (repo) => {
    if (repo === "alice/unknown") throw new Error("読めない");
    return visibilities[repo] ?? "MISSING";
  },
  workPlace: () => scratch,
  world: world(),
  approvals: approvals(HEAD),
  permits: new Permits(),
  ...over,
});

const call = (bot: string, more: Partial<Call> = {}): Call => ({ session: { bot }, cwd: scratch, chain: [], created: [], ...more });

const ref = (dst: string, src = "refs/heads/work", flag = "*"): Ref => ({ flag, src, dst });
const push = (repo: string, refs: Ref[] = [ref("refs/heads/work")], words = ["push", "origin", "work"]): Facts => ({
  tool: "git",
  words,
  destinations: [{ url: `https://github.com/${repo}.git`, refs }],
});
const gh = (words: string[], repos: string[] = ["alice/open"], files: { name: string; text: string }[] = []): Facts => ({ tool: "gh", words, repos, files });

const reason = (verdict: Verdict) => ("deny" in verdict ? verdict.deny : undefined);
const SECRET = `ghp_${"x".repeat(36)}`;

describe("確認役の、上流への貢献の判断", () => {
  const facts = (nameWithOwner: string, more: object = {}) => ({ nameWithOwner, visibility: "PUBLIC" as const, isFork: false, defaultBranch: "main", ...more });
  const repos: Record<string, ReturnType<typeof facts>> = {
    "up/lib": facts("up/lib"),
    "up/secret": { ...facts("up/secret"), visibility: "PRIVATE" as never },
    "alice/lib": facts("alice/lib", { isFork: true, parent: "up/lib" }),
    "alice/orphan": facts("alice/orphan", { isFork: true, parent: "up/secret" }),
  };
  const upstream = rules({
    world: world({
      repo: async (repo) => repos[repo],
      look: async (repo) => ({ facts: repos[repo] }),
      view: async (_kind, _repo, number) => ({ author: { login: number === "3" ? "alice" : "mallory" } }),
    }),
  });
  const posted = (...words: string[]) => judge(gh(words, ["up/lib"]), call("implementer"), upstream);

  test("上流への PR とコメントは通し、ほかの書き込みは止める", async () => {
    expect(await posted("pr", "create", "-R", "up/lib", "--head", "alice:12-fix", "--title", "t", "--body", "b")).toEqual({ allow: true });
    expect(await posted("pr", "comment", "3", "-R", "up/lib", "--body", "b")).toEqual({ allow: true });
    expect(await posted("issue", "comment", "5", "-R", "up/lib", "--body", "b")).toEqual({ allow: true });
    expect(await posted("pr", "edit", "3", "-R", "up/lib", "--title", "t")).toEqual({ allow: true });
    expect(reason(await posted("pr", "edit", "4", "-R", "up/lib", "--title", "t"))).toContain("PR ではありません");
    expect(reason(await posted("issue", "create", "-R", "up/lib", "--title", "t", "--body", "b"))).toContain("コメントだけ");
    expect(reason(await posted("pr", "create", "-R", "up/lib", "--head", "mallory:x", "--title", "t", "--body", "b"))).toContain("--head alice:");
    expect(reason(await posted("pr", "comment", "3", "-R", "up/lib", "--body", SECRET))).toContain("鍵の形");
    expect(reason(await judge(gh(["pr", "comment", "3", "-R", "up/secret", "--body", "b"], ["up/secret"]), call("implementer"), upstream))).toContain("public ではない");
  });

  test("fork への push は、親を知らせて送る中身を確かめてから通す", async () => {
    const sent = push("alice/lib");
    expect(await judge(sent, call("implementer"), upstream)).toEqual({ outgoing: true, parents: { "https://github.com/alice/lib.git": "up/lib" } });
    const checked = { ...sent, outgoing: { "https://github.com/alice/lib.git": { emails: [NOREPLY], files: [], text: "fix" } } } as Facts;
    expect(await judge(checked, call("implementer"), upstream)).toEqual({ allow: true });
  });

  test("fork でも、既定のブランチ、削除、強制、確かめられない親は止める", async () => {
    expect(reason(await judge(push("alice/lib", [ref("refs/heads/main")]), call("implementer"), upstream))).toContain("既定のブランチ");
    expect(reason(await judge(push("alice/lib", [ref("refs/heads/work", "", "-")]), call("implementer"), upstream))).toContain("fork");
    expect(reason(await judge(push("alice/lib", [ref("refs/tags/v1", "refs/tags/v1")]), call("implementer"), upstream))).toContain("fork");
    expect(reason(await judge(push("alice/lib", [ref("refs/heads/work", "refs/heads/work", "+")]), call("implementer"), upstream))).toContain("強制 push");
    expect(reason(await judge(push("alice/orphan"), call("implementer"), upstream))).toContain("確かめられない fork");
    expect(reason(await judge(push("up/lib"), call("implementer"), upstream))).toContain("alice のリポジトリではありません");
  });

  test("送るコミットからは、親を指す remote の分だけを除く", async () => {
    const answers: Record<string, string> = {
      remote: "origin\nupstream\nother",
      "remote get-url --push --all origin": "https://github.com/alice/lib.git",
      "remote get-url --push --all upstream": "https://github.com/up/lib.git",
      "remote get-url --push --all other": "https://github.com/alice/closed.git",
      "remote get-url --all origin": "https://github.com/alice/lib.git",
      "remote get-url --all upstream": "ssh://github.com/up/lib.git",
      "remote get-url --all other": "https://github.com/alice/closed.git",
    };
    const git: Run = (args) => ({ code: 0, out: answers[args.filter((word) => word !== "--no-replace-objects").join(" ")] ?? "", err: "" });
    const seen: string[][] = [];
    const url = "https://github.com/alice/lib.git";
    await collectOutgoing(["push", "origin", "work"], [{ url, refs: [ref("refs/heads/work")] }], git, async (_git, have) => (seen.push(have), { emails: [], files: [], text: "" }), { [url]: "up/lib" });
    expect(seen).toEqual([["--remotes=upstream"]]);
  });
});

describe("確認役の push の判断", () => {
  test("public と本体のリポジトリへは、実装の役でなければ送れない", async () => {
    for (const repo of ["alice/open", "alice/cos-app", "alice/unknown"]) {
      expect(reason(await judge(push(repo), call("progress"), rules()))).toBeString();
    }
    expect(await judge(push("alice/closed"), call("progress"), rules())).toEqual({ allow: true });
    expect(await judge(push("alice/closed", [ref("refs/heads/main")]), call("skill-publisher"), rules())).toEqual({ allow: true });
  });

  test("実装の役は、既定のブランチへ送れず、public は送るコミットを調べてから通る", async () => {
    expect(reason(await judge(push("alice/closed", [ref("refs/heads/main")]), call("implementer"), rules()))).toContain("既定のブランチ");
    expect(await judge(push("alice/closed", [ref("refs/heads/main", "refs/heads/main", "=")]), call("implementer"), rules())).toEqual({ allow: true });
    const facts = push("alice/open");
    expect(await judge(facts, call("implementer"), rules())).toEqual({ outgoing: true });
    const sent = (emails: string[], text: string): Facts => ({ ...facts, outgoing: { "https://github.com/alice/open.git": { emails, files: [], text } } }) as Facts;
    expect(await judge(sent([NOREPLY], "fix"), call("implementer"), rules())).toEqual({ allow: true });
    expect(reason(await judge(sent(["alice@example.com"], "fix"), call("implementer"), rules()))).toContain("名義");
    expect(reason(await judge(sent([NOREPLY], SECRET), call("implementer"), rules()))).toContain("鍵の形");
    expect(reason(await judge({ ...facts, outgoing: {} } as Facts, call("implementer"), rules()))).toContain("remote の名前");
  });

  test("実装の役は強制の更新と守るブランチへ送れず、検証の役は送れない", async () => {
    expect(reason(await judge(push("alice/closed", [ref("refs/heads/work", "refs/heads/work", "+")]), call("implementer"), rules()))).toContain("強制 push");
    for (const branch of ["master", "develop", "release/1", "gh-pages"]) {
      expect(reason(await judge(push("alice/closed", [ref(`refs/heads/${branch}`)]), call("implementer"), rules()))).toContain("直接 push しないでください");
    }
    expect(await judge(push("alice/closed", [ref("refs/tags/release-1", "refs/tags/release-1")]), call("implementer"), rules())).toEqual({ allow: true });
    expect(reason(await judge(push("alice/closed"), call("verifier"), rules()))).toContain("検証する bot");
  });

  test("公開範囲を調べられない push は、前に調べた値があれば public とみなして調べる", async () => {
    const last = { nameWithOwner: "alice/closed", isFork: false, defaultBranch: "main" };
    const limited = rules({ world: world({ look: async () => ({ explain: async () => "回数制限です", last }) }) });
    const facts = push("alice/closed");
    expect(await judge(facts, call("implementer"), limited)).toEqual({ outgoing: true });
    const sent = { ...facts, outgoing: { "https://github.com/alice/closed.git": { emails: [NOREPLY], files: [], text: SECRET } } } as Facts;
    expect(reason(await judge(sent, call("implementer"), limited))).toContain("public とみなします");
    expect(reason(await judge(push("alice/closed", [ref("refs/heads/main")]), call("implementer"), limited))).toContain("既定のブランチ");
    expect(reason(await judge(facts, call("progress"), limited))).toContain("調べられないので、push を止めました");
  });

  test("公開範囲を調べられず、前に調べた値も無い push は止める", async () => {
    for (const bot of ["implementer", "progress"]) {
      expect(reason(await judge(push("alice/unknown"), call(bot), rules()))).toContain("調べられないので、push を止めました");
    }
  });

  test("調べ直しで private と分かった push は通る", async () => {
    const found = { nameWithOwner: "alice/closed", visibility: "PRIVATE" as const, isFork: false, defaultBranch: "main" };
    const failing = async (): Promise<never> => {
      throw new Error("GraphQL");
    };
    const retried = rules({ world: world({ repo: failing, look: async () => ({ facts: found, byRest: true }) }), visibility: failing });
    for (const bot of ["implementer", "progress"]) {
      expect(await judge(push("alice/closed"), call(bot), retried)).toEqual({ allow: true });
    }
  });

  test("リポジトリを作る gh の中の push は、同じ gh の下から、そのリポジトリへ1回だけ通る", async () => {
    const created = [{ pid: 20, repo: "alice/closed", until: Date.now() + 60_000 }];
    const inner = push("alice/closed", [ref("refs/heads/main", "HEAD")]);
    expect(reason(await judge(inner, call("implementer", { chain: [30, 21], created }), rules()))).toContain("既定のブランチ");
    expect(reason(await judge(push("alice/open", [ref("refs/heads/main")]), call("implementer", { chain: [30, 20], created }), rules()))).toContain("既定のブランチ");
    expect(await judge(inner, call("implementer", { chain: [30, 20], created }), rules())).toEqual({ allow: true });
    expect(reason(await judge(inner, call("implementer", { chain: [30, 20], created }), rules()))).toContain("既定のブランチ");
  });
});

describe("確認役の gh の書き込みの判断", () => {
  const writes = [
    ["api", "-X", "POST", "repos/alice/open/issues", "-f", "title=a"],
    ["issue", "create", "-t", "a", "-b", "b"],
    ["pr", "review", "1", "-b", "b"],
    ["issue", "close", "1", "--comment", "b"],
    ["release", "create", "v1", "--notes", "b"],
    ["gist", "create", "a.txt"],
  ];

  test("実装でない役の public への書き込みは、漏れが無ければ通り、漏れがあれば止まる", async () => {
    for (const words of writes) {
      expect(await judge(gh(words), call("progress"), rules())).toEqual({ allow: true });
      expect(reason(await judge(gh(words, ["alice/open"], [{ name: "a.txt", text: SECRET }]), call("progress"), rules()))).toContain("鍵の形");
      expect(reason(await judge(gh(words, ["alice/open"], [{ name: ".env", text: "" }]), call("progress"), rules()))).toContain("環境変数のファイル");
    }
    expect(reason(await judge(gh(["issue", "comment", "1", "-b", "alice/closed#3"], ["other/open"]), call("progress"), rules()))).toContain("private");
  });

  test("private への書き込みは調べず、公開範囲を確かめられない宛先は止める", async () => {
    expect(await judge(gh(["issue", "comment", "1", "-b", SECRET], ["alice/closed"]), call("progress"), rules())).toEqual({ allow: true });
    expect(reason(await judge(gh(["issue", "comment", "1", "-b", "b"], ["alice/unknown"]), call("progress"), rules()))).toContain("確かめられません");
    expect(reason(await judge(gh(["gist", "create", "-d", SECRET], []), call("progress"), rules()))).toContain("鍵の形");
    expect(reason(await judge(gh(["api", "-X", "PUT", "repos/alice/open/contents/a"]), call("progress"), rules()))).toContain("中身を確かめられません");
  });

  test("実装の役は、issue と PR の文だけを調べ、ほかの人のリポジトリに issue は作れない", async () => {
    expect(await judge(gh(["issue", "comment", "1", "-F", "-"], ["alice/open"], [{ name: "-", text: "ok" }]), call("implementer"), rules())).toEqual({ allow: true });
    expect(reason(await judge(gh(["issue", "comment", "1", "-F", "-"], ["alice/open"], [{ name: "-", text: SECRET }]), call("implementer"), rules()))).toContain("鍵の形");
    expect(reason(await judge(gh(["issue", "create", "-t", "t", "-b", "b"], ["other/open"]), call("implementer"), rules()))).toContain("alice のリポジトリではありません");
    expect(await judge(gh(["release", "create", "v1", "--notes", SECRET]), call("implementer"), rules())).toEqual({ allow: true });
  });

  test("中身を読めないと分かった書き込みは止める", async () => {
    expect(reason(await judge({ ...gh(["gist", "create"]), opaque: "エディタ" }, call("progress"), rules()))).toContain("確かめられない");
  });
});

describe("確認役のマージと許可", () => {
  const merge = gh(["pr", "merge", "1", "-R", "alice/closed", "--squash", "--match-head-commit", HEAD, "--author-email", NOREPLY], ["alice/closed"]);

  test("マージは、マネージャーが合格の記録と CI を満たすときだけ通る", async () => {
    expect(await judge(merge, call("manager"), rules())).toEqual({ allow: true });
    expect(reason(await judge(merge, call("implementer"), rules()))).toContain("マージできません");
    expect(reason(await judge(merge, call("manager"), rules({ approvals: approvals() })))).toContain("合格の記録がありません");
    const failing = world({ pr: async () => ({ ...pr, checks: [{ name: "ci", state: "failed" }] }) });
    expect(reason(await judge(merge, call("manager"), rules({ world: failing })))).toContain("CI が通っていません");
  });

  const removal = gh(["repo", "delete", "alice/closed", "--yes"], ["alice/closed"]);

  test("券の無い削除は許可待ちに出し、押された後のやり直しが1回だけ通る", async () => {
    const permits = new Permits();
    const shared = rules({ permits });
    expect(reason(await judge(removal, call("progress"), shared))).toContain("許可待ち");
    const [waiting] = permits.list();
    expect(waiting?.command).toBe("gh repo delete alice/closed --yes");
    permits.decide(waiting!.id, true);
    const session: Session = { bot: "progress" };
    expect(await judge(removal, call("progress", { session }), shared)).toEqual({ allow: true });
    expect(reason(await judge(removal, call("progress", { session }), shared))).toContain("許可待ち");
  });

  test("hook が画面の許可で通した分は、同じセッションの確認役で1回ずつ使える", async () => {
    const permits = new Permits();
    const session: Session = { bot: "progress" };
    const hook = guardRelease(permits, 5_000, undefined, (kinds) => permits.pass(session, kinds));
    const command = "gh repo delete alice/closed --yes";
    const asked = hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: scratch, agent_type: "progress" } as never, undefined, signal);
    permits.decide(permits.list()[0]!.id, true);
    await asked;
    expect(permits.usePass({ bot: "progress" }, "外のサービスやリポジトリのデータの削除")).toBe(false);
    expect(await judge(removal, call("progress", { session }), rules({ permits }))).toEqual({ allow: true });
    expect(reason(await judge(removal, call("progress", { session }), rules({ permits })))).toContain("許可待ち");
  });

  test("設定で消える ref がある push も、許可が要る", async () => {
    const gone = push("alice/closed", [ref("refs/heads/work", "", "-")], ["push", "origin"]);
    expect(reason(await judge(gone, call("progress"), rules()))).toContain("許可待ち");
  });

  test("bot の public の作成は、待たせずに断る", async () => {
    const permits = new Permits();
    expect(reason(await judge(gh(["repo", "create", "alice/new", "--public"], ["alice/new"]), call("progress"), rules({ permits })))).toContain("--public");
    expect(permits.list()).toEqual([]);
  });

  test("知らせだけで始まった返事の入口は、許可待ちも出さない", async () => {
    const permits = new Permits();
    const verdict = await judge(removal, call("cos", { session: { bot: "cos", byOwner: () => false } }), rules({ permits }));
    expect(reason(verdict)).toContain("bot の知らせ");
    expect(permits.list()).toEqual([]);
  });
});

describe("gh の語の読み方", () => {
  const none = () => undefined;

  test("読むだけの呼び出しを見分ける", () => {
    for (const words of [["pr", "view", "1"], ["issue", "comment", "--help"], ["api", "repos/a/b"], ["api", "-X", "GET", "x", "-f", "a=1"], ["api", "graphql", "-f", "query={viewer{login}}"], ["auth", "git-credential", "get"]]) {
      expect(ghReads(words, none)).toBe(true);
    }
    for (const words of [["issue", "comment", "1"], ["issue", "comment", "1", "--body", "--help"], ["api", "x", "-f", "a=1"], ["api", "graphql", "-f", "query=mutation{x}"], ["api", "graphql", "-F", "query=@missing"], ["pr", "review", "1"]]) {
      expect(ghReads(words, none)).toBe(false);
    }
  });

  test("別名は解き、シェルを通す別名と拡張は中の呼び出しに任せる", () => {
    const aliases = parseAliases("co: pr checkout\nx: repo delete $1\n\"y\": '!echo hi'\n");
    expect(ghWords(["co", "3"], aliases)).toEqual(["pr", "checkout", "3"]);
    expect(ghWords(["x", "a/b", "--yes"], aliases)).toEqual(["repo", "delete", "a/b", "--yes"]);
    expect(ghWords(["y"], aliases)).toBe("pass");
    expect(ghWords(["some-extension"], aliases)).toBe("pass");
    expect(ghWords(["-R", "a/b", "issue", "new"], aliases)).toEqual(["issue", "create", "-R", "a/b"]);
  });

  test("短いフラグのまとまりから宛先を読み切れない書き込みは止める", () => {
    const run = (out: string) => () => ({ code: 0, out, err: "" });
    const read = (...words: string[]) =>
      ghFacts(words, { gh: run(""), git: run("origin\thttps://github.com/alice/closed.git (push)"), cwd: scratch, env: {}, home: scratch, stdin: () => "" }) as GhFacts & { opaque?: string };
    for (const words of [["release", "create", "v1", "-zR", "alice/open"], ["label", "create", "x", "-zRalice/open"], ["issue", "comment", "1", "-zR", "alice/open"]]) {
      expect(read(...words).opaque).toContain("短いフラグ");
    }
    for (const words of [["label", "create", "x", "-R", "alice/open"], ["label", "create", "x", "-Ralice/open"], ["issue", "comment", "1", "-R=alice/open", "-b", "b"], ["pr", "create", "-Ralice/open"]]) {
      expect(read(...words)).toMatchObject({ repos: expect.arrayContaining(["alice/open"]) });
      expect(read(...words).opaque).toBeUndefined();
    }
    expect(read("gist", "create", "-zR", "-").opaque).toBeUndefined();
  });
});

describe("送る物の読み方", () => {
  const dir = join(scratch, "objects");
  const bare = join(dir, "remote.git");
  const work = join(dir, "work");
  mkdirSync(dir, { recursive: true });
  const ssh = join(dir, "ssh");
  writeFileSync(ssh, `#!/bin/sh\nfor last; do :; done\nexec sh -c "\${last%% *} '${bare}'"\n`);
  chmodSync(ssh, 0o755);
  const env = { PATH: "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_SSH_COMMAND: ssh, GIT_SSH_VARIANT: "simple", GIT_AUTHOR_NAME: "author", GIT_AUTHOR_EMAIL: NOREPLY, GIT_COMMITTER_NAME: "committer-word", GIT_COMMITTER_EMAIL: NOREPLY };
  const git: Run = (args) => {
    const { exitCode, stdout, stderr } = Bun.spawnSync(["/usr/bin/git", "-C", work, ...args], { env, stdout: "pipe", stderr: "pipe" });
    return { code: exitCode ?? 1, out: stdout.toString().replace(/\n$/, ""), err: stderr.toString() };
  };
  const must = (...args: string[]) => {
    const ran = git(args);
    expect(ran.code).toBe(0);
    return ran.out;
  };
  const url = "github.com:alice/open.git";
  const sent = async (source: string, dst = `refs/tags/${source}`) => (await collectOutgoing(["push", "origin", source], [{ url, refs: [ref(dst, source)] }], git, outgoingOf))[url]!;
  Bun.spawnSync(["/usr/bin/git", "init", "-q", "--bare", "-b", "main", bare], { env });
  Bun.spawnSync(["/usr/bin/git", "init", "-q", "-b", "main", work], { env });
  must("commit", "-q", "--allow-empty", "-m", "published-word");
  must("remote", "add", "origin", `git@${url}`);
  must("push", "-q", "origin", "main");
  must("commit", "-q", "--allow-empty", "-m", "fresh-word");

  test("コミットは書かれたまま読み、宛先にある分は除く", async () => {
    const { text } = await sent("main", "refs/heads/dst-word");
    for (const word of ["fresh-word", "committer-word", "dst-word"]) expect(text).toContain(word);
    expect(text).not.toContain("published-word");
  });

  test("タグは、タグ自体の欄と、指す先の中身を読む", async () => {
    must("-c", "user.name=tagger-word", "-c", `user.email=${NOREPLY}`, "tag", "-a", "annotated", "-m", "note-word");
    expect((await sent("annotated")).text).toContain("note-word");
    writeFileSync(join(work, "blob.txt"), "blob-word\n");
    must("tag", "blob", must("hash-object", "-w", "blob.txt"));
    expect((await sent("blob")).text).toContain("blob-word");
    must("add", "blob.txt");
    must("tag", "tree", must("write-tree"));
    const tree = await sent("tree");
    expect(tree.files).toEqual(["blob.txt"]);
    expect(tree.text).toContain("blob-word");
  });

  test("宛先にある物を聞けないときは、送る物を読まずに失敗する", async () => {
    const silent: Run = (args) => (args.includes("ls-remote") ? { code: 128, out: "", err: "ls-remote-word" } : git(args));
    await expect(collectOutgoing(["push", "origin", "main"], [{ url, refs: [ref("refs/heads/main", "main")] }], silent, outgoingOf)).rejects.toThrow("ls-remote-word");
  });

  test("名前で送る注記つきタグの文も、public の検査に掛ける", async () => {
    must("tag", "-a", "noted", "-m", "alice/closed#3");
    const facts = push("alice/open", [ref("refs/tags/noted", "refs/tags/noted")], ["push", "origin", "noted"]) as Extract<Facts, { tool: "git" }>;
    const outgoing = { "https://github.com/alice/open.git": await sent("noted") };
    expect(reason(await judge({ ...facts, outgoing }, call("implementer"), rules()))).toContain("private");
  });

  test("宛先で消えたブランチのコミットは、手元の追跡 ref に残っていても読む", async () => {
    must("checkout", "-q", "-b", "gone", "origin/main");
    must("commit", "-q", "--allow-empty", "-m", "removed-word");
    must("push", "-q", "origin", "gone");
    Bun.spawnSync(["/usr/bin/git", "-C", bare, "update-ref", "-d", "refs/heads/gone"], { env });
    expect((await sent("gone", "refs/heads/gone")).text).toContain("removed-word");
    must("checkout", "-q", "main");
  });

  test("手元の見え方の差し替えを使わずに読む", async () => {
    const clean = must("commit-tree", "HEAD^{tree}", "-p", "HEAD~1", "-m", "other-word");
    must("replace", "HEAD", clean);
    expect((await sent("main", "refs/heads/main")).text).toContain("fresh-word");
  });
});

describe("git の事実の集め方", () => {
  const dir = join(scratch, "repos");
  const bare = join(dir, "remote.git");
  const work = join(dir, "work");
  mkdirSync(dir, { recursive: true });
  const ssh = join(dir, "ssh");
  writeFileSync(ssh, `#!/bin/sh\nfor last; do :; done\nexec sh -c "\${last%% *} '${bare}'"\n`);
  chmodSync(ssh, 0o755);
  const env = { PATH: "/usr/bin:/bin", HOME: dir, GIT_SSH_COMMAND: ssh, GIT_SSH_VARIANT: "simple", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: NOREPLY, GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: NOREPLY };
  const git: Run = (args) => {
    const { exitCode, stdout, stderr } = Bun.spawnSync(["/usr/bin/git", "-C", work, ...args], { env, stdout: "pipe", stderr: "pipe" });
    return { code: exitCode ?? 1, out: stdout.toString().replace(/\n$/, ""), err: stderr.toString() };
  };
  const must = (...args: string[]) => expect(git(args).code).toBe(0);
  Bun.spawnSync(["/usr/bin/git", "init", "-q", "--bare", "-b", "main", bare], { env });
  Bun.spawnSync(["/usr/bin/git", "init", "-q", "-b", "main", work], { env });
  must("commit", "-q", "--allow-empty", "-m", "one");
  must("remote", "add", "origin", "git@github.com:alice/open.git");
  must("remote", "add", "near", bare);
  must("push", "-q", "origin", "main");
  must("checkout", "-q", "-b", "work");
  must("commit", "-q", "--allow-empty", "-m", "two");
  must("config", "alias.send", "push");

  const never = () => false;
  const tip = () => Bun.spawnSync(["/usr/bin/git", "-C", bare, "rev-parse", "--verify", "-q", "refs/heads/work"], { env }).stdout.toString();

  test("宛先と ref は、別名と引数の無い形も git に解かせ、何も送らない", async () => {
    for (const args of [["send", "-q", "origin", "work"], ["-c", "push.default=current", "push"]]) {
      const facts = gitFacts(args, git, never);
      expect(facts).toMatchObject({ tool: "git", destinations: [{ url: "github.com:alice/open.git", refs: [{ flag: "*", dst: "refs/heads/work" }] }] });
    }
    expect(tip()).toBe("");
    const facts = gitFacts(["push", "origin", "work"], git, never) as Exclude<Facts, { tool: "gh" }>;
    const outgoing = await collectOutgoing(["push", "origin", "work"], facts.destinations, git, outgoingOf);
    expect(outgoing["github.com:alice/open.git"]?.text).toContain("two");
    expect(outgoing["github.com:alice/open.git"]?.text).not.toContain("one");
  }, 60_000);

  test("送らない下位コマンドと手元への push は、そのまま通す", () => {
    expect(gitFacts(["status"], git, never)).toBe("pass");
    expect(gitFacts(["push", "near", "work:other"], git, never)).toBe("pass");
    expect(gitFacts(["send-pack", "--stateless-rpc", "x"], git, never)).toBe("pass");
    expect(gitFacts(["lfs", "pull"], git, (name) => name === "git-lfs")).toBe("pass");
  }, 60_000);

  test("調べる実行が失敗したら、同じ失敗を返し、打ち消す指定は読まない", () => {
    expect(gitFacts(["push", "origin", "missing"], git, never)).toMatchObject({ failed: { code: 1 } });
    for (const args of [["push", "--no-dry-run", "origin", "work"], ["send-pack", "x"], ["nothing"]]) {
      expect((gitFacts(args, git, never) as { opaque?: string }).opaque).toBeString();
    }
    expect(tip()).toBe("");
  }, 60_000);

  test("利用者名の落ちた形を含めて、GitHub の宛先を読む", () => {
    for (const url of ["github.com:alice/open.git", "git@github.com:alice/open.git", "https://github.com/alice/open", "https://<user>:<token>@github.com/alice/open.git", "ssh://github.com/alice/open.git", "ssh://<user>@ssh.github.com:443/alice/open.git"]) {
      expect(repoOfDestination(url)).toBe("alice/open");
    }
    expect(repoOfDestination("https://example.com/github.com/alice/open")).toBeUndefined();
  });

  test("porcelain の行を宛先と ref にする", () => {
    expect(parsePorcelain("To a\n-\t:refs/heads/x\t[deleted]\nDone")).toEqual([{ url: "a", refs: [{ flag: "-", src: "", dst: "refs/heads/x" }] }]);
  });
});

describe("gh の書き込み先の集め方", () => {
  type Where = { remote?: string; env?: Record<string, string> };
  const ran = (out: string) => ({ code: 0, out, err: "" });
  const collect = (args: string[], { remote = "alice/open", env = {} }: Where = {}) =>
    ghFacts(args, {
      gh: () => ran(""),
      git: () => ran(`origin\thttps://github.com/${remote}.git (push)`),
      cwd: scratch,
      env,
      home: scratch,
      stdin: () => "",
    }) as GhFacts & { opaque?: string };
  const repos = (args: string[], where?: Where) => collect(args, where).repos;

  const HIDDEN = "https://github.com/alice/closed/issues/1";
  const THEIRS = "https://github.com/other/open/issues/1";

  test("フラグの値は、どの書き方でも書き込み先に数えない", () => {
    for (const words of [
      ["issue", "comment", "1", "-b", HIDDEN],
      ["issue", "comment", "1", "--body", HIDDEN],
      ["issue", "comment", "1", `--body=${HIDDEN}`],
      ["issue", "comment", "1", `-b${HIDDEN}`],
      ["issue", "comment", "1", `-b=${HIDDEN}`],
      ["issue", "create", "-t", HIDDEN, "-b", "b"],
      ["pr", "create", "-dt", HIDDEN, "-b", "b"],
      ["pr", "review", "1", "-a", "-b", HIDDEN],
      ["issue", "close", "1", "-c", HIDDEN],
      ["issue", "comment", "1", "-b", "-Ralice/closed"],
      ["issue", "create", "-t", "--repo=alice/closed", "-b", "b"],
    ]) {
      expect(repos(words)).toEqual(["alice/open"]);
    }
    expect(repos(["gist", "create", "-d", HIDDEN])).toEqual([]);
  });

  test("-R と対象の URL が無ければ、GH_REPO か cwd の remote が書き込み先になる", () => {
    expect(repos(["issue", "comment", "1", "-b", THEIRS], { env: { GH_REPO: "alice/closed" } })).toEqual(["alice/closed"]);
    expect(repos(["pr", "create", "-t", "a", "-b", THEIRS], { remote: "alice/closed" })).toEqual(["alice/closed"]);
    expect(repos(["label", "clone", HIDDEN])).toEqual(["alice/open"]);
    expect(repos(["issue", "transfer", "1", "alice/closed"])).toEqual(["alice/closed", "alice/open"]);
    expect(repos(["repo", "autolink", "create", "K-", HIDDEN])).toEqual(["alice/open"]);
  });

  test("-R と対象の位置の URL は、書き込み先になる", () => {
    for (const words of [
      ["issue", "comment", "1", "-R", "other/open", "-b", HIDDEN],
      ["issue", "comment", "1", "-Rother/open", "-b", "b"],
      ["issue", "comment", "1", "--repo=other/open", "-b", "b"],
      ["issue", "comment", THEIRS, "-b", HIDDEN],
      ["pr", "comment", "--edit-last", THEIRS, "-b", "b"],
      ["pr", "review", "-a", THEIRS],
      ["repo", "edit", "other/open", "--homepage", "https://example.com/alice/closed"],
    ]) {
      expect(repos(words)).toEqual(["other/open"]);
    }
    expect(repos(["repo", "create", "alice/new", "-h", HIDDEN, "-d", "alice/closed"])).toEqual(["alice/new"]);
    expect(repos(["-R", "alice/closed", "issue", "create", "-t", "a", "-b", "b", "--"])).toEqual(["alice/closed"]);
  });

  test("値を取るか分からないフラグの後の対象は、cwd と一緒に書き込み先にする", () => {
    expect(repos(["pr", "ready", "--undo", THEIRS])).toEqual(["other/open", "alice/open"]);
    expect(repos(["repo", "delete", "--yes", "alice/closed"])).toEqual(["alice/closed", "alice/open"]);
  });

  test("api は、パスの位置だけを読み、置き換えには GH_REPO を先に使う", () => {
    expect(repos(["api", "repos/alice/open/issues", "--jq", "repos/alice/closed", "-f", `body=${HIDDEN}`])).toEqual(["alice/open"]);
    expect(repos(["api", "-XPOST", "--input", "repos/alice/closed", "https://api.github.com/repos/other/open/issues"])).toEqual(["other/open"]);
    expect(repos(["api", "gists", "-f", "description=a", "--jq", "repos/alice/closed"])).toEqual([]);
    expect(repos(["api", "repos/{owner}/{repo}/issues", "-f", "title=a"], { env: { GH_REPO: "alice/closed" } })).toEqual(["alice/closed"]);
    expect(repos(["api", "repos/{owner}/{repo}/issues", "-f", "title=a"])).toEqual(["alice/open"]);
  });

  test("public への書き込みは、文の中身によらず漏れを調べる", async () => {
    for (const words of [
      ["issue", "comment", "1", "-b", `${HIDDEN} ${SECRET}`],
      ["issue", "comment", "1", "-b", HIDDEN],
      ["issue", "create", "-t", HIDDEN, "-b", SECRET],
      ["issue", "comment", "1", "-R", "alice/open", "-b", HIDDEN],
    ]) {
      expect(reason(await judge(collect(words), call("progress"), rules()))).toContain("public に出る書き込み");
    }
  });

  test("宛先のフラグは、どこに書いても宛先として読む", async () => {
    for (const words of [
      ["--repo=alice/open", "issue", "comment", "1", "-b", SECRET],
      ["-Ralice/open", "issue", "comment", "1", "-b", SECRET],
      ["issue", "-R", "alice/open", "comment", "1", "-b", SECRET],
      ["issue", "--repo=alice/open", "comment", "1", "-b", SECRET],
      ["-R", "alice/open", "issue", "create", "-t", "--", "-b", SECRET],
    ]) {
      const facts = collect(words, { remote: "alice/closed" });
      expect(facts.repos).toContain("alice/open");
      expect(reason(await judge(facts, call("progress"), rules()))).toContain("鍵の形");
    }
  });

  test("大文字と小文字の違いで、対象を読み落とさない", () => {
    const where = { remote: "alice/closed" };
    expect(repos(["issue", "comment", "https://GitHub.com/other/open/issues/1", "-b", "b"], where)).toEqual(["other/open"]);
    expect(repos(["repo", "edit", "GitHub.com/other/open", "-d", "d"], where)).toEqual(["other/open"]);
    expect(repos(["issue", "comment", "1", "-b", "b"], { remote: "alice/open".replace("alice", "Alice") })).toEqual(["Alice/open"]);
  });

  test("下位コマンドか対象を読めない書き込みは止める", async () => {
    for (const words of [
      ["issue", "--unknown", "comment", "1", "-b", "b"],
      ["--unknown", "issue", "comment", "1", "-b", "b"],
      ["issue", "comment", "https://example.com/1", "-b", "b"],
      ["pr", "comment", "ssh://example.com/1", "-b", "b"],
      ["repo", "edit", "example.com/other/open", "-d", "d"],
    ]) {
      expect(reason(await judge(collect(words), call("progress"), rules()))).toContain("確かめられない");
    }
    expect(collect(["api", "-X", "POST", "repos/alice/open/issues"]).opaque).toBeUndefined();
  });

  test("文の中の他人のリポジトリの参照では、実装の役の投稿を止めない", async () => {
    const words = ["issue", "comment", "1", "-R", "alice/open", "-b", `${THEIRS} を参照しました`];
    expect(await judge(collect(words), call("implementer"), rules())).toEqual({ allow: true });
  });
});

describe("呼んだ bot の見分け", () => {
  const parents = new Map([[30, 20], [20, 10], [10, 1], [31, 1], [40, 11], [11, 1]]);
  const system: Lineage = { owns: async (pid) => [30, 31, 40].includes(pid), parent: (pid) => parents.get(pid) };
  const sessions = new Map<number, Session>([[10, { bot: "progress" }], [11, { bot: "implementer" }]]);
  const who = async (claimed: number) => (await identify(claimed, 1, 2, (pid) => sessions.get(pid), system))?.session.bot;

  test("親をたどって、サーバーが立てた claude の bot を返す", async () => {
    expect(await who(30)).toBe("progress");
    expect(await who(40)).toBe("implementer");
  });

  test("親が切れているか、OS がその接続の持ち主と認めない pid は、分からないとする", async () => {
    for (const claimed of [31, 20, 0]) expect(await who(claimed)).toBeUndefined();
  });
});

describe("差し込んだ git と gh", () => {
  const dir = join(scratch, "shim");
  mkdirSync(dir, { recursive: true });
  const calls = join(dir, "calls");
  const fake = join(dir, "gh-real");
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\ncase "$1 $2" in "alias list") exit 0 ;; esac\ncase "$*" in *--body-file*) printf 'stdin=%s\\n' "$(cat)" ;; *) echo ran ;; esac\n`);
  chmodSync(fake, 0o755);
  const server = serveGuard((pid) => (pid === process.pid ? { bot: "implementer" } : undefined), rules());
  const guard = installGuard(join(dir, "guard"), { git: "/usr/bin/git", gh: fake }, server.port!);
  const env = guardedEnv(unguarded(process.env) as Record<string, string>, guard);
  afterAll(() => server.stop(true));

  const sh = async (command: string, stdin = "") => {
    const child = Bun.spawn(["/bin/sh", "-c", command], { cwd: dir, env: { ...env, HOME: dir }, stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { out, err, code };
  };

  test("確認役を通った書き込みは本物に届き、標準入力もそのまま渡る", async () => {
    expect(await sh("gh issue comment 1 -R alice/open --body-file -", "hello")).toMatchObject({ out: "stdin=hello\n", code: 0 });
    const leaked = await sh("gh issue comment 1 -R alice/open --body-file -", SECRET);
    expect(leaked.code).not.toBe(0);
    expect(leaked.err).toContain("CoS の決まりで止めました");
    expect(leaked.out).toBe("");
    writeFileSync(join(dir, "note.md"), SECRET);
    expect((await sh("gh issue comment 1 -R alice/open --body-file note.md")).err).toContain("鍵の形");
  }, 60_000);

  test("サーバーが止まると、書き込みは止まり、読むだけは通る", async () => {
    server.stop(true);
    const before = existsSync(calls) ? readFileSync(calls, "utf8") : "";
    const write = await sh("gh issue comment 1 -R alice/open -b x");
    expect(write.code).not.toBe(0);
    expect(write.err).toContain("確認役が答えないので");
    expect((await sh("gh pr view 1")).out).toBe("ran\n");
    expect((await sh("gh api repos/alice/open")).out).toBe("ran\n");
    expect((await sh("git init -q -b main r && git -C r status --porcelain")).code).toBe(0);
    expect(readFileSync(calls, "utf8").slice(before.length)).not.toContain("issue comment 1 -R alice/open -b x");
  }, 60_000);
});

test("外の確認役を引き継いだ環境は、元の PATH に戻す", () => {
  expect(unguarded({ PATH: "/g:/usr/bin", COS_GUARD_BIN: "/g", GIT_EXEC_PATH: "/x", ZDOTDIR: "/z", HOME: "/h" })).toEqual({ PATH: "/usr/bin", HOME: "/h" });
});
