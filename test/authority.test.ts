import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Approvals } from "../src/server/approvals.ts";
import { guardAuthority, mergeableInOwnRepo } from "../src/server/authority.ts";
import type { Github } from "../src/server/config.ts";
import { denyDevWorker } from "../src/server/devguard.ts";
import { denyPublicRepo } from "../src/server/publicguard.ts";
import { denyReadOnlyWrites } from "../src/server/readonly.ts";
import { checkOf, realWorld, type ChangedFile, type Outgoing, type PrFacts, type RepoFacts, type Seed, type World } from "../src/server/world.ts";
import { github, NOREPLY, policy } from "./support.ts";

const BUILDER = "implementer";
const MERGER = "dev-manager";
const VERIFIER = "verifier";

const HEAD = "a".repeat(40);
const MOVED = "b".repeat(40);
const HOME = "/home/k";
const SPACE = `${HOME}/.cos/space`;
const SEED = `${SPACE}/work/implementer/cos-new`;

const facts = (nameWithOwner: string, visibility: RepoFacts["visibility"], more: Partial<RepoFacts> = {}): RepoFacts => ({
  nameWithOwner,
  visibility,
  isFork: false,
  defaultBranch: "main",
  ...more,
});
const REPOS: Record<string, RepoFacts> = {
  "alice/closed": facts("alice/closed", "PRIVATE"),
  "alice/open": facts("alice/open", "PUBLIC"),
  "alice/trunked": facts("alice/trunked", "PRIVATE", { defaultBranch: "next" }),
  "alice/forked": facts("alice/forked", "PUBLIC", { isFork: true }),
  "alice/moved": facts("someone/moved", "PRIVATE"),
  "alice/cos-app": facts("alice/cos-app", "PRIVATE"),
  "someone/lib": facts("someone/lib", "PUBLIC"),
};
const goodPr: PrFacts = { state: "OPEN", isDraft: false, author: "alice", crossRepository: false, base: "main", head: HEAD, checks: [], changedFiles: 1, closes: [] };
const cleanOutgoing: Outgoing = { emails: [NOREPLY], files: ["README.md"], text: "+ 使い方を足す alice/open#3" };
const goodSeed: Seed = { root: SEED, branch: "main", commits: 1, dirty: false, remotes: 0, files: ["README.md"], text: "+# cos-new" };

type Setup = { github?: Github; pr?: Partial<PrFacts>; files?: ChangedFile[] | "unreadable"; url?: string; outgoing?: Partial<Outgoing>; seed?: Partial<Seed>; existing?: string[]; body?: string; verdict?: string; broken?: boolean };

function world(setup: Setup): World {
  return {
    github: setup.github ?? github,
    projectsDir: `${HOME}/projects`,
    view: async (_kind, repo, number) => ({ author: { login: `${repo}#${number}` === "alice/open#5" ? "mallory" : "alice" } }),
    authors: async () => [],
    home: HOME,
    repo: async (repo) => {
      if (setup.broken) throw new Error("gh が落ちた");
      return REPOS[repo.toLowerCase()];
    },
    pr: async () => ({ ...goodPr, ...setup.pr }),
    files: async (repo) => {
      if (repo !== "alice/cos-app") throw new Error("ほかの repo の変更ファイルは調べない");
      if (setup.files === "unreadable") throw new Error("一覧を読めない");
      return setup.files ?? [];
    },
    pushUrls: async () => (setup.url === undefined ? ["https://github.com/alice/closed.git"] : setup.url === "" ? [] : [setup.url]),
    outgoing: async () => ({ ...cleanOutgoing, ...setup.outgoing }),
    seed: async () => ({ ...goodSeed, ...setup.seed }),
    exists: (path) => (setup.existing ?? []).includes(path),
    read: () => setup.body ?? "",
  };
}

const newApprovals = () => new Approvals(join(mkdtempSync(join(tmpdir(), "cos-approvals-")), "approvals"));
const signal = { signal: new AbortController().signal };
type Decision = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };

const passed = (repo = "alice/closed", head = HEAD) => `判定: 合格 ${repo}#3 ${head}\n\n完了の条件は満たした`;

async function reasonFor(bot: string | undefined, command: string, setup: Setup = {}): Promise<string | undefined> {
  const approvals = newApprovals();
  if (setup.verdict !== undefined) {
    approvals.record(setup.verdict);
  }
  const input = { hook_event_name: "PreToolUse", cwd: "/tmp", agent_id: "a", agent_type: bot, tool_name: "Bash", tool_input: { command } } as never;
  for (const hook of [guardAuthority(policy, SPACE, approvals, world(setup)), denyReadOnlyWrites(policy), denyDevWorker(policy, SPACE, `${HOME}/projects`)]) {
    const output = ((await hook(input, "t", signal)) as Decision).hookSpecificOutput;
    if (output?.permissionDecision === "deny") return output.permissionDecisionReason;
  }
  return undefined;
}

const merge = (repo = "alice/closed", head = HEAD) => `gh pr merge 3 -R ${repo} --squash --match-head-commit ${head} --author-email ${NOREPLY}`;

describe("マージ", () => {
  test("verifier が合格にした head の PR は、private でも public でも dev-manager が通せる", async () => {
    expect(await reasonFor(MERGER, merge(), { verdict: passed() })).toBeUndefined();
    expect(await reasonFor(MERGER, `${merge()} 2>&1`, { verdict: passed() })).toBeUndefined();
    expect(await reasonFor(MERGER, merge("alice/open"), { verdict: passed("alice/open") })).toBeUndefined();
    expect(await reasonFor(MERGER, merge(), { verdict: passed(), pr: { checks: [{ name: "test", state: "passed" }] } })).toBeUndefined();
  });

  const stopped: [string, string, Setup, string][] = [
    ["合格の前", merge(), {}, "合格の控えが無い"],
    ["不合格の後", merge(), { verdict: `判定: 不合格 alice/closed#3 ${HEAD}` }, "合格の控えが無い"],
    ["判定できない", merge(), { verdict: `判定: 判定できない alice/closed#3 ${HEAD}` }, "合格の控えが無い"],
    ["SHA の無い合格", merge(), { verdict: "判定: 合格 alice/closed#3" }, "合格の控えが無い"],
    ["別の repo の合格", merge(), { verdict: passed("alice/open") }, "合格の控えが無い"],
    ["合格の後に head が動いた", merge(), { verdict: passed(), pr: { head: MOVED } }, "head が"],
    ["動いた後の head を指した", merge("alice/closed", MOVED), { verdict: passed(), pr: { head: MOVED } }, "合格にした head は"],
    ["CI が落ちている", merge(), { verdict: passed(), pr: { checks: [{ name: "test", state: "failed" }] } }, "CI が通っていない"],
    ["CI が動いている", merge(), { verdict: passed(), pr: { checks: [{ name: "test", state: "pending" }] } }, "CI が通っていない"],
    ["他人の repo", merge("someone/lib"), { verdict: passed("someone/lib") }, "alice の repo ではない"],
    ["他人の repo の fork", merge("alice/forked"), { verdict: passed("alice/forked") }, "fork"],
    ["ほかの owner に移った repo", merge("alice/moved"), { verdict: passed("alice/moved") }, "移っている"],
    ["他人が出した PR", merge(), { verdict: passed(), pr: { author: "someone" } }, "PR ではない"],
    ["fork から来た PR", merge(), { verdict: passed(), pr: { crossRepository: true } }, "PR ではない"],
    ["下書き", merge(), { verdict: passed(), pr: { isDraft: true } }, "下書き"],
    ["マージ済み", merge(), { verdict: passed(), pr: { state: "MERGED" } }, "MERGED"],
    ["base が既定のブランチでない", merge(), { verdict: passed(), pr: { base: "other" } }, "base"],
    ["名義の指定が無い", merge("alice/open").replace(/ --author-email .*/, ""), { verdict: passed("alice/open") }, "--author-email"],
    ["--match-head-commit が無い", `gh pr merge 3 -R alice/closed --squash --author-email ${NOREPLY}`, { verdict: passed() }, "形が違う"],
    ["--admin", `${merge()} --admin`, { verdict: passed() }, "--admin は付けない"],
    ["--auto", `${merge()} --auto`, { verdict: passed() }, "--auto は付けない"],
    ["-R が無い", merge().replace("-R alice/closed ", ""), { verdict: passed() }, "-R"],
    ["ほかのコマンドとつないだ", `cd /tmp && ${merge()}`, { verdict: passed() }, "単独"],
    ["gh api のマージ", "gh api -X PUT repos/alice/closed/pulls/3/merge", { verdict: passed() }, "単独"],
    ["公開範囲を確かめられない", merge(), { verdict: passed(), broken: true }, "確かめられなかった"],
  ];
  for (const [label, command, setup, phrase] of stopped) {
    test(`止める: ${label}`, async () => expect(await reasonFor(MERGER, command, setup)).toContain(phrase));
  }

  for (const bot of ["progress", "researcher", "skill-publisher", BUILDER, VERIFIER, "cos", undefined]) {
    for (const command of [merge(), "gh pr -R alice/closed merge 3", "gh api -X PUT repos/alice/closed/pulls/3/merge", 'echo "$(gh pr merge 3)"', "bash -c 'gh pr merge 3'"]) {
      test(`${bot} からは止める: ${command.slice(0, 50)}`, async () => expect(await reasonFor(bot, command, { verdict: passed() })).toContain("マージするのは dev-manager だけ"));
    }
  }
  test("マージという語があるだけの読むコマンドは止めない", async () => {
    expect(await reasonFor("progress", "gh pr list -R alice/closed --search merge")).toBeUndefined();
    expect(await reasonFor("researcher", "echo 'gh pr merge 3'")).toBeUndefined();
  });

  test("後から来た不合格と、読めない報告は、前の合格を取り消す", () => {
    for (const later of [`判定: 不合格 alice/closed#3 ${HEAD}`, "判定: 不合格。alice/closed#3 は落ちた", `${passed()}\n${passed("alice/closed", MOVED)}`]) {
      const approvals = newApprovals();
      approvals.record(passed());
      expect(approvals.head("alice/closed", 3)).toBe(HEAD);
      approvals.record(later);
      expect(approvals.head("alice/closed", 3)).toBeUndefined();
    }
  });
  test("飾りの付いた判定も読む", () => {
    for (const report of [`**判定: 合格** \`alice/closed#3 ${HEAD}\``, `1. 判定: 合格 alice/closed#3 ${HEAD}`]) {
      const approvals = newApprovals();
      approvals.record(report);
      expect(approvals.head("alice/closed", 3)).toBe(HEAD);
    }
  });
  test("CI の状態", () => {
    expect(checkOf({ name: "a", status: "COMPLETED", conclusion: "SUCCESS" }).state).toBe("passed");
    expect(checkOf({ name: "a", status: "COMPLETED", conclusion: "SKIPPED" }).state).toBe("passed");
    expect(checkOf({ name: "a", status: "COMPLETED", conclusion: "FAILURE" }).state).toBe("failed");
    expect(checkOf({ name: "a", status: "IN_PROGRESS", conclusion: "" }).state).toBe("pending");
    expect(checkOf({ context: "a", state: "PENDING" }).state).toBe("pending");
    expect(checkOf({ context: "a", state: "SUCCESS" }).state).toBe("passed");
    expect(checkOf({ context: "a", state: "ERROR" }).state).toBe("failed");
  });
});

describe("定義とコードの repo のマージ", () => {
  const own = (files: Setup["files"], pr: Partial<PrFacts> = {}, verdict: string | undefined = passed("alice/cos-app")) =>
    reasonFor(MERGER, merge("alice/cos-app"), { verdict, files, pr: { changedFiles: Array.isArray(files) ? files.length : 1, ...pr } });
  const paths = (...list: string[]): ChangedFile[] => list.map((path) => ({ path }));
  const screen = paths("src/web/app/AppSidebar.tsx", "docs/design.md", "README.md", ".claude/skills/verify-cos/features/limits.md", "test/web-timeline.test.ts");

  test("画面と文書だけの PR は通す", async () => {
    expect(await own(screen)).toBeUndefined();
    expect(await own([{ path: "docs/new.md", previousPath: "docs/old.md" }])).toBeUndefined();
  });

  const outside = [
    "src/server/authority.ts", "src/shared/protocol.ts", ".claude/agents/dev-manager.md", ".claude/settings.json", ".claude/hooks/x.ts", ".claude/skills/other/SKILL.md",
    "CLAUDE.md", "package.json", "bun.lock", "bunfig.toml", "vite.config.ts", "tsconfig.json", ".gitignore", ".github/workflows/x.yml", "scripts/check-guard.ts",
    "test/authority.test.ts", "test/guard.test.ts", "test/fixtures/web-x.jsonl", "docs/CLAUDE.md", "src/web/AGENTS.md", "docs/.claude/agents/x.md", "docs/run.ts",
    "src/web/postcss.config.ts", "src/web/.postcssrc.ts", "src/web/package.json", "src/web/.env", ".claude/skills/verify-cos/.claude/x.md", "SRC/web/x.ts", "まだ無い種類.md",
  ];
  test.each(outside)("範囲の外が1つでもあれば、名前を出して止める: %s", async (path) => {
    const reason = await own([...screen, { path }]);
    expect(reason).toContain(path);
    expect(reason).not.toContain("AppSidebar");
    expect(reason).toContain("マージは持ち主");
  });
  test("改名は、元の名前も新しい名前も見る", async () => {
    expect(await own([{ path: "docs/guard.md", previousPath: "src/server/guard.ts" }])).toContain("src/server/guard.ts");
    expect(await own([{ path: "src/server/guard.ts", previousPath: "docs/guard.md" }])).toContain("src/server/guard.ts");
  });
  test("外のファイルが多いときは、10件までと残りの件数を出す", async () => {
    expect(await own(paths(...Array.from({ length: 12 }, (_, i) => `src/server/${i}.ts`)))).toContain("ほか2件");
  });
  test("一覧が読めない、空、件数が合わないときは止める", async () => {
    expect(await own("unreadable")).toContain("確かめられなかった");
    expect(await own([], { changedFiles: 0 })).toContain("合わない");
    expect(await own(screen, { changedFiles: 3001 })).toContain("合わない");
  });
  test("ほかの条件は、alice/cos-app でも緩まない", async () => {
    expect(await own(screen, {}, "")).toContain("合格の控えが無い");
    expect(await own(screen, { head: MOVED })).toContain("head が");
    expect(await own(screen, { crossRepository: true })).toContain("PR ではない");
    expect(await own(screen, { checks: [{ name: "test", state: "failed" }] })).toContain("CI が通っていない");
  });
  const root = join(import.meta.dir, "..");
  const views = "src/shared/views.ts";

  test("画面に返す型だけの PR は、同じ条件を通れば通す", async () => {
    expect(await own(paths(views))).toBeUndefined();
    expect(await own(paths(views), {}, "")).toContain("合格の控えが無い");
    expect(await own(paths(views), { head: MOVED })).toContain("head が");
    expect(await own(paths(views), { checks: [{ name: "build", state: "failed" }] })).toContain("CI が通っていない");
  });

  // 見張りと同じプロセスで動くので、bot が書き換えてマージすると見張りを外せる。
  test.each([
    [["src/server/display.ts"]], [["src/server/links.ts"]], [["test/display.test.ts"]], [["test/links.test.ts"]],
    [["src/server/display.ts", "src/server/links.ts"]],
    [["src/server/display.ts", "src/server/links.ts", "test/display.test.ts", "test/links.test.ts"]],
  ])("見張りと同じプロセスで動くコードと、その試験だけの PR は止める: %j", async (changed) => {
    const reason = await own(paths(...changed));
    for (const path of changed) expect(reason).toContain(path);
    expect(reason).toContain("マージは持ち主");
  });

  test.each([
    ...["access", "agents", "app", "approvals", "authority", "botmaker", "botruns", "claims", "claude", "commands", "config", "contract", "conversations", "creates", "crew", "delegation", "desk", "devguard", "env", "floor", "ghargs", "guard", "hooks", "http", "index", "leaks", "ledger", "memory", "owners", "paths", "posts", "processes", "profile", "publicguard", "pushes", "readonly", "reducer", "settings", "space", "trackerguard", "transcript", "trust", "workplace", "world"].map((name) => `src/server/${name}.ts`),
    ...["display", "events", "images", "kept", "links", "models", "notice", "records", "replay", "slots"].map((name) => `src/server/${name}.ts`),
    "src/shared/protocol.ts", "test/boundary.test.ts", "src/server/sub/links.ts", "src/server/sub/display.ts", "src/server/links.tsx", "src/server/views.ts", "src/shared/sub/views.ts", "src/shared/views.tsx", "test/views.test.ts", "test/display.test.ts", "test/images.test.ts", "test/links.test.ts", "test/models.test.ts", "test/records.test.ts", "test/replay.test.ts", "test/slots.test.ts", "test/support.ts", "test/transcript-fixture.ts",
  ])("サーバー側でも止める: %s", async (path) => {
    expect(await own(paths(views, path))).toContain(path);
  });

  test("通る側への改名でも、元の名前で止める", async () => {
    expect(await own([{ path: views, previousPath: "src/server/guard.ts" }])).toContain("src/server/guard.ts");
    expect(await own([{ path: "test/web-x.test.ts", previousPath: "test/guard.test.ts" }])).toContain("test/guard.test.ts");
    expect(await own([{ path: "src/server/crew.ts", previousPath: views }])).toContain("src/server/crew.ts");
  });

  test("いまの repo で通るサーバー側のファイルは、views.ts だけ", () => {
    const tracked = ["src/server", "src/shared", "src/site", "scripts", ".claude/agents", "test"]
      .flatMap((dir) => [...new Bun.Glob(`${dir}/**/*`).scanSync({ cwd: root, dot: true })])
      .filter((path) => !path.startsWith("test/web-"));
    expect(tracked.length).toBeGreaterThan(40);
    expect(tracked.filter(mergeableInOwnRepo).sort()).toEqual([views]);
  });

  // 見張りが読み込むファイルを bot がマージできると、そこを書き換えて見張りを緩められる。
  test("見張りが直接か間接に import するファイルは、どれも範囲の外", async () => {
    const reached = new Set<string>();
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const follow = async (path: string): Promise<void> => {
      if (reached.has(path)) return;
      reached.add(path);
      // 型だけの import は、実行時に読み込まれないので数えない。
      for (const { path: from } of transpiler.scanImports(await Bun.file(join(root, path)).text())) {
        if (from.startsWith(".")) await follow(join(dirname(path), from));
      }
    };
    for (const name of ["access", "approvals", "authority", "commands", "creates", "devguard", "ghargs", "guard", "hooks", "leaks", "memory", "owners", "paths", "posts", "publicguard", "pushes", "readonly", "trackerguard", "trust", "world"]) await follow(`src/server/${name}.ts`);
    expect(reached).toContain("src/shared/protocol.ts");
    expect([...reached].filter(mergeableInOwnRepo)).toEqual([]);
  });
});

describe("push と PR", () => {
  const open = "git@github.com:alice/open.git";
  const push = "git -C /w push -u origin 12-fix";
  test("alice の repo には、private でも public でも通す", async () => {
    expect(await reasonFor(BUILDER, push)).toBeUndefined();
    expect(await reasonFor(BUILDER, "cd /w && bun test && git push -u origin 12-fix")).toBeUndefined();
    expect(await reasonFor(BUILDER, push, { url: open })).toBeUndefined();
    expect(await reasonFor(BUILDER, "cd /w && git push -u origin 12-fix", { url: open })).toBeUndefined();
  });

  test("定義とコードの repo にも、同じ条件で push と PR を通す", async () => {
    expect(await reasonFor(BUILDER, push, { url: "https://github.com/alice/cos-app.git" })).toBeUndefined();
    expect(await reasonFor(BUILDER, "gh pr create -R alice/cos-app --head 12-fix --title x --body y")).toBeUndefined();
  });

  test("push の無いコマンドは、ディレクトリが変数でも止めない", async () => {
    expect(await reasonFor(BUILDER, 'cd "$W" && git add -A && git -C "$W" commit -m x')).toBeUndefined();
  });

  const stopped: [string, string, Setup, string][] = [
    ["変数のディレクトリへ移ってからの push", 'cd "$W" && git push origin 12-fix', {}, "ディレクトリを読めない"],
    ["他人の repo", push, { url: "https://github.com/someone/lib.git" }, "alice の repo ではない"],
    ["alice の名前で始まるだけの owner", push, { url: "https://github.com/alice-x/lib.git" }, "alice の repo ではない"],
    ["GitHub でない宛先", push, { url: "https://evil.example/github.com/alice/closed.git" }, "GitHub の repo ではない"],
    ["他人の repo の fork", push, { url: "https://github.com/alice/forked" }, "fork"],
    ["定義とコードの repo の main", "git -C /w push origin main", { url: "https://github.com/alice/cos-app.git" }, "main"],
    ["定義とコードの repo への強制の push", "git -C /w push --force origin 12-fix", { url: "https://github.com/alice/cos-app.git" }, "--force"],
    ["既存の repo の main", "git -C /w push origin main", {}, "main"],
    ["main でない既定のブランチ", "git -C /w push origin next", { url: "https://github.com/alice/trunked" }, "既定のブランチ"],
    ["強制の push", "git -C /w push --force origin 12-fix", {}, "--force"],
    ["+ の強制の push", "git -C /w push origin +12-fix", {}, "強制"],
    ["宛先を読めない", push, { url: "" }, "宛先を読めない"],
    ["URL の直書き", "git push https://github.com/alice/closed.git 12-fix", {}, "remote の名前"],
    ["変数のディレクトリ", 'git -C "$W" push origin 12-fix', {}, "ディレクトリを読めない"],
    ["同じコマンドでの宛先の付け替え", "git -C /w remote set-url origin https://github.com/someone/lib && git -C /w push origin 12-fix", {}, "同じコマンドで"],
    ["-c での宛先の付け替え", "git -c remote.origin.pushurl=https://github.com/someone/lib push origin 12-fix", {}, "-C のほか"],
    ["二重引用符の中の push", 'echo "$(git push origin main)"', {}, "main"],
    ["public で、コミットと push をつないだ", "git -C /w commit -m x && git -C /w push origin 12-fix", { url: open }, "単独のコマンド"],
    ["public で、主のメールの名義", push, { url: open, outgoing: { emails: [NOREPLY, "me@example.com"] } }, "me@example.com"],
    ["public で、.env", push, { url: open, outgoing: { files: ["app/.env.local"] } }, ".env.local"],
    ["public で、鍵", push, { url: open, outgoing: { text: `+token = ghp_${"a".repeat(36)}` } }, "鍵の形"],
    ["public で、本人のメール", push, { url: open, outgoing: { text: "+連絡先 someone@private.example" } }, "privatePatterns"],
    ["public で、private の repo の番号", push, { url: open, outgoing: { text: "+ alice/closed#4 の続き" } }, "alice/closed の番号"],
    ["public で、alice/secret の番号の URL", push, { url: open, outgoing: { text: "+ https://github.com/alice/secret/issues/9" } }, "alice/secret の番号"],
    ["公開範囲を確かめられない", push, { broken: true }, "確かめられなかった"],
    ["他人の repo への PR", "gh pr create -R someone/lib --head 12-fix --title x --body y", {}, "alice の repo ではない"],
    ["宛先の無い PR", "gh pr create --head 12-fix --title x --body y", {}, "-R"],
    ["fork への PR", "gh pr create -R alice/forked --head 12-fix --title x --body y", {}, "fork"],
    ["URL で指した他人の PR へのコメント", "gh pr comment https://github.com/someone/lib/pull/1 -R alice/closed --body x", {}, "番号で書く"],
    ["public の PR 本文に private の番号", "gh pr create -R alice/open --head 12-fix --title x --body-file /tmp/b.md", { existing: ["/tmp/b.md"], body: "Refs alice/secret#9" }, "alice/secret の番号"],
    ["public の PR の、まだ無い本文", "gh pr create -R alice/open --head 12-fix --title x --body-file /tmp/b.md", {}, "読めない"],
    ["public の PR の、変数の本文", 'gh pr create -R alice/open --head 12-fix --title x --body "$BODY"', {}, "変数を使わない"],
  ];
  for (const [label, command, setup, phrase] of stopped) {
    test(`止める: ${label}`, async () => expect(await reasonFor(BUILDER, command, setup)).toContain(phrase));
  }

  test("public の repo の PR と issue は、本文が読めれば通す", async () => {
    const body = { existing: ["/tmp/b.md"], body: "Closes #12\n\nREADME の誤字を直す" };
    expect(await reasonFor(BUILDER, "gh pr create -R alice/open --head 12-fix --title '誤字を直す' --body-file /tmp/b.md", body)).toBeUndefined();
    expect(await reasonFor(BUILDER, "gh issue edit 12 -R alice/open --add-assignee alice")).toBeUndefined();
  });

  test("public の repo の作成は、どの bot からも止める", async () => {
    const call = async (agent_type: string) =>
      ((await denyPublicRepo(policy, github)(
        { hook_event_name: "PreToolUse", cwd: "/tmp", agent_type, tool_name: "Bash", tool_input: { command: "gh repo create alice/x --public" } } as never,
        "t",
        signal,
      )) as Decision).hookSpecificOutput?.permissionDecision;
    for (const bot of ["skill-publisher", "researcher", BUILDER]) expect(await call(bot)).toBe("deny");
  });
});

describe("新しいプロジェクト", () => {
  const create = `gh repo create alice/cos-new --private --source ${SEED} --push`;
  test("空いている名前で、コミット1つの private の repo は通す", async () => {
    expect(await reasonFor(BUILDER, create)).toBeUndefined();
    expect(await reasonFor(BUILDER, `${create} --description '試験用'`)).toBeUndefined();
  });
  test("呼び出しごとの作業の置き場の下で作った repo も通す", async () => {
    const nested = `${SPACE}/work/implementer/a1b2c3/cos-new`;
    expect(await reasonFor(BUILDER, create.replace(SEED, nested), { seed: { root: nested } })).toBeUndefined();
  });

  const stopped: [string, string, Setup, string][] = [
    ["public", create.replace("--private", "--public"), {}, "--public は付けない"],
    ["公開範囲の指定が無い", create.replace(" --private", ""), {}, "private だけ"],
    ["ほかの owner", create.replace("alice/cos-new", "someone/cos-new"), {}, "作れるのは alice/"],
    ["owner の無い名前", create.replace("alice/cos-new", "cos-new"), {}, "作れるのは alice/"],
    ["GitHub に同じ名前がある", create.replace("alice/cos-new", "alice/closed"), {}, "GitHub に既にある"],
    ["手元に同じ名前がある", create, { existing: [`${HOME}/projects/cos-new`] }, "既にある"],
    ["コミットが2つ", create, { seed: { commits: 2 } }, "最初のコミット1つだけ"],
    ["main でない", create, { seed: { branch: "dev" } }, "最初のコミット1つだけ"],
    ["未コミットの変更", create, { seed: { dirty: true } }, "コミットしていない"],
    ["remote がある", create, { seed: { remotes: 1 } }, "もう remote"],
    [".env", create, { seed: { files: [".env"] } }, ".env"],
    ["親の repo の中", create, { seed: { root: `${HOME}/other` } }, "根ではない"],
    ["自分の置き場の外", create.replace(SEED, `${HOME}/Documents/cos`), {}, "の下で作る"],
    ["--push が無い", create.replace(" --push", ""), {}, "形が違う"],
    ["ほかのコマンドとつないだ", `${create} && git -C ${SEED} push origin main`, {}, "単独"],
    ["作った後の main への push", `git -C ${SEED} push origin main`, {}, "main"],
  ];
  for (const [label, command, setup, phrase] of stopped) {
    test(`止める: ${label}`, async () => expect(await reasonFor(BUILDER, command, setup)).toContain(phrase));
  }
  for (const bot of ["progress", MERGER, VERIFIER]) test(`${bot} は作れない`, async () => expect(await reasonFor(bot, create)).toBeString());
  test("公開範囲の変更と削除は止める", async () => {
    for (const command of ["gh repo edit alice/closed --visibility public", "gh repo delete alice/closed --yes"]) expect(await reasonFor(BUILDER, command)).toBeString();
  });
});

describe("本物の git から読む", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cos-authority-")));
  const real = realWorld({ github, projectsDir: root });
  const git = (dir: string, ...args: string[]) => {
    const done = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=k", "-c", "user.email=me@example.com", ...args]);
    if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  };
  const dir = join(root, "seed");
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# seed\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "最初");

  test("最初のコミットの形", async () => {
    expect(await real.seed(dir)).toMatchObject({ root: dir, branch: "main", commits: 1, dirty: false, remotes: 0, files: ["README.md"] });
    expect(await real.pushUrls(dir, "origin")).toEqual([]);
  });
  test("まだ出していないコミットの、名義、ファイル、文、足した行", async () => {
    const bare = join(root, "bare.git");
    Bun.spawnSync(["git", "init", "-q", "--bare", bare]);
    git(dir, "remote", "add", "origin", bare);
    git(dir, "push", "-q", "origin", "main");
    git(dir, "checkout", "-qb", "fix");
    writeFileSync(join(dir, ".env"), "KEY=たした行\n");
    git(dir, "add", "-f", ".env");
    git(dir, "commit", "-qm", "文の中身");
    const outgoing = await real.outgoing(dir, "origin", "fix");
    expect(outgoing.emails).toEqual(["me@example.com"]);
    expect(outgoing.files).toEqual([".env"]);
    expect(outgoing.text).toContain("文の中身");
    expect(outgoing.text).toContain("KEY=たした行");
    expect(outgoing.text).not.toContain("# seed");
    expect(await real.pushUrls(dir, "origin")).toEqual([bare]);
    await expect(real.outgoing(dir, "origin", "nothing")).rejects.toThrow();
  });
});

test("本物の世界は、この利用者のホームを使う", () => {
  expect(realWorld({ github, projectsDir: "/p" }).home).toBe(homedir());
});
