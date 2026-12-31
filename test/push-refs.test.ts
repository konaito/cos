import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pushViolation } from "../src/server/pushes.ts";
import { realWorld, type run } from "../src/server/world.ts";
import { github, NOREPLY } from "./support.ts";

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "a",
  GIT_COMMITTER_NAME: "a",
  GIT_AUTHOR_EMAIL: NOREPLY,
  GIT_COMMITTER_EMAIL: NOREPLY,
};

type Lookup = "private" | "public" | "rest" | "assumed";
const LOOKUPS: Lookup[] = ["private", "public", "rest", "assumed"];
const NARROWED: Lookup[] = ["rest", "assumed"];
const DEFAULT = "既定のブランチです";
const ONLY_BRANCH = "ローカルのブランチの名前";
const SLOW = 120_000;

function repository(...setup: string[][]) {
  const base = mkdtempSync(join(tmpdir(), "cos-push-refs-"));
  const bare = join(base, "bare.git");
  const dir = join(base, "x");
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", dir, ...args], { env });
  const must = (...args: string[]) => {
    if (git(...args).exitCode !== 0) throw new Error(`git ${args.join(" ")} が失敗した`);
  };
  Bun.spawnSync(["git", "init", "-q", "--bare", "-b", "main", bare], { env });
  Bun.spawnSync(["git", "init", "-q", "-b", "main", dir], { env });
  must("commit", "-q", "--allow-empty", "-m", "init");
  must("remote", "add", "origin", bare);
  must("push", "-q", "-u", "origin", "main");
  must("commit", "-q", "--allow-empty", "-m", "main の次");
  must("switch", "-q", "-c", "fix", "--track", "origin/main");
  must("commit", "-q", "--allow-empty", "-m", "直し");
  must("tag", "-a", "-m", "印", "v1");
  for (const args of setup) must(...args);

  // git 自身が決める宛先。
  const destinations = (ref: string) =>
    git("push", "--dry-run", "--porcelain", "origin", ref)
      .stdout.toString()
      .split("\n")
      .map((line) => line.split("\t")[1]?.split(":").at(-1))
      .filter((to): to is string => !!to);

  const judge = async (lookup: Lookup) => {
    let down = false;
    const exec: typeof run = async (cmd) => {
      if (cmd[0] === "gh") {
        if (cmd[1] === "repo") {
          if (down) return { code: 1, out: "", err: "GraphQL: API rate limit already exceeded" };
          const visibility = lookup === "public" ? "PUBLIC" : "PRIVATE";
          return { code: 0, err: "", out: JSON.stringify({ nameWithOwner: "alice/closed", visibility, isFork: false, defaultBranchRef: { name: "main" } }) };
        }
        if (lookup !== "rest" || !cmd[3]?.startsWith("repos/")) return { code: 1, out: "", err: "HTTP 502" };
        return { code: 0, err: "", out: `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify({ full_name: "alice/closed", visibility: "private", fork: false, default_branch: "main" })}` };
      }
      if (cmd.includes("get-url")) return { code: 0, err: "", out: "https://github.com/alice/closed.git\n" };
      const done = Bun.spawnSync(cmd, { env });
      return { code: done.exitCode ?? 1, out: done.stdout.toString(), err: done.stderr.toString() };
    };
    const world = realWorld({ github, projectsDir: base }, exec, new Map());
    await world.repo("alice/closed");
    down = lookup === "rest" || lookup === "assumed";
    return (refs: string, before = "") => pushViolation(`${before}git -C ${dir} push -u origin ${refs}`, base, world);
  };

  return { destinations, judge };
}

const SPELLINGS = ["main", "refs/heads/main", "heads/main", "HEAD", "@", "head", "fix", "refs/heads/fix", "heads/fix", "alias", "v1", "main:main", "HEAD:main", "fix:heads/main", "+main", "+fix", ":main", ":", "'refs/heads/*'"];
const unquoted = (spelled: string) => spelled.replaceAll("'", "");

const STATES: [string, string[][]][] = [
  ["設定なしで作業のブランチ", []],
  ["既定のブランチを checkout している", [["switch", "-q", "main"]]],
  ["push.default が upstream", [["config", "push.default", "upstream"]]],
  ["push.default が tracking", [["config", "push.default", "tracking"]]],
  ["remote の push の指定がある", [["config", "remote.origin.push", "refs/heads/fix:refs/heads/main"]]],
  ["別名の ref が既定のブランチを指す", [["symbolic-ref", "refs/heads/alias", "refs/heads/main"]]],
];

describe("宛先が既定のブランチになる push", () => {
  test.each(STATES)(
    "どの調べの状態でも止める: %s",
    async (_, setup) => {
      const s = repository(...setup);
      const reaching = SPELLINGS.filter((spelled) => s.destinations(unquoted(spelled)).includes("refs/heads/main"));
      expect(reaching.length).toBeGreaterThan(5);
      for (const lookup of LOOKUPS) {
        const reason = await s.judge(lookup);
        for (const spelled of reaching) expect({ lookup, spelled, reason: await reason(spelled) }).toMatchObject({ reason: expect.any(String) });
      }
    },
    SLOW,
  );

  test.each(LOOKUPS)(
    "引数から宛先が分かるものは、既定のブランチだと断る: %s",
    async (lookup) => {
      const reason = await repository(["switch", "-q", "main"]).judge(lookup);
      for (const spelled of ["main", "refs/heads/main", "heads/main", "HEAD", "@", "main:main", "HEAD:main", "fix:heads/main", "+main", ":main", "'+refs/heads/*'"]) {
        expect({ spelled, reason: await reason(spelled) }).toMatchObject({ reason: expect.stringContaining(DEFAULT) });
      }
    },
    SLOW,
  );

  test(
    "シェルが展開する引数は、読み取れないと断る",
    async () => {
      const reason = await repository().judge("private");
      for (const spelled of ['"$BRANCH"', "ma{in,}"]) expect(await reason(spelled)).toContain("読み取れません");
    },
    SLOW,
  );

  test(
    "別名の行き先は、前のコマンドが変えうるときは読み取れないと断る",
    async () => {
      const reason = await repository().judge("private");
      expect(await reason("HEAD")).toBeUndefined();
      expect(await reason("HEAD", "git switch main && ")).toContain("読み取れません");
      expect(await reason("HEAD", "git status && ")).toBeUndefined();
    },
    SLOW,
  );
});

describe("調べ直した push と public とみなした push", () => {
  test.each(STATES)(
    "通るのは、同じ名前のローカルブランチへ届くものだけ: %s",
    async (_, setup) => {
      const s = repository(...setup);
      for (const lookup of NARROWED) {
        const reason = await s.judge(lookup);
        for (const spelled of SPELLINGS) {
          if ((await reason(spelled)) !== undefined) continue;
          const ref = unquoted(spelled);
          expect({ lookup, spelled, to: s.destinations(ref) }).toMatchObject({ to: [`refs/heads/${ref.replace(/^refs\/heads\//, "")}`] });
        }
      }
    },
    SLOW,
  );

  test.each(NARROWED)(
    "ローカルブランチそのものの名前は通す: %s",
    async (lookup) => {
      const reason = await repository().judge(lookup);
      expect(await reason("fix")).toBeUndefined();
      expect(await reason("refs/heads/fix")).toBeUndefined();
      expect(await reason("fix", "git status && ")).toEqual(lookup === "rest" ? undefined : expect.stringContaining("単独のコマンド"));
    },
    SLOW,
  );

  test.each(NARROWED)(
    "ブランチそのものでないものは通さない: %s",
    async (lookup) => {
      const reason = await repository(["branch", "v2"], ["tag", "v2"], ["symbolic-ref", "refs/heads/alias", "refs/heads/fix"]).judge(lookup);
      for (const spelled of ["HEAD", "@", "heads/fix", "v1", "v2", "alias", "Fix", "nothing", "fix:fix", "+fix", "fix v1"]) {
        expect({ spelled, reason: await reason(spelled) }).toMatchObject({ reason: expect.stringContaining(ONLY_BRANCH) });
      }
    },
    SLOW,
  );

  test.each([
    ["remote の push の指定", "remote.origin.push", "refs/heads/*:refs/heads/*"],
    ["remote の mirror", "remote.origin.mirror", "true"],
    ["タグを一緒に送る指定", "push.followTags", "true"],
    ["submodule を一緒に送る指定", "push.recurseSubmodules", "on-demand"],
    ["submodule をたどる指定", "submodule.recurse", "true"],
    ["upstream へ送る指定", "push.default", "upstream"],
  ])(
    "送る先や送る物が変わる設定があれば通さない: %s",
    async (_, key, value) => {
      const s = repository(["config", key, value]);
      for (const lookup of NARROWED) expect(await (await s.judge(lookup))("fix")).toBeDefined();
    },
    SLOW,
  );

  test.each(NARROWED)(
    "HEAD の指す先と ref の名前を変えない git add と commit の後ろは、単独と同じに扱う: %s",
    async (lookup) => {
      const reason = await repository().judge(lookup);
      const before = "git add -A && git commit -q -m '直し' && ";
      expect(await reason("fix", before)).toEqual(lookup === "rest" ? undefined : expect.stringContaining("単独のコマンド"));
      expect(await reason("main", before)).toContain(DEFAULT);
      for (const unsafe of ["git checkout fix && ", "git switch -c other && ", "git commit -q -m x > out && ", 'git commit -q -m "$(cat msg)" && ']) {
        expect({ unsafe, reason: await reason("fix", unsafe) }).toMatchObject({ reason: expect.stringContaining("状態を変えうる") });
      }
    },
    SLOW,
  );

  test.each(NARROWED)(
    "出力のまとめ先は、送るブランチに数えない: %s",
    async (lookup) => {
      const reason = await repository().judge(lookup);
      expect(await reason("fix 2>&1")).toBeUndefined();
      expect(await reason("fix >/dev/null 2>&1")).toBeUndefined();
      expect(await reason("2>&1 main")).toContain(DEFAULT);
    },
    SLOW,
  );

  test.each(NARROWED)(
    "ref や設定を変えうるコマンドの後ろでは通さない: %s",
    async (lookup) => {
      const reason = await repository().judge(lookup);
      expect(await reason("fix", "git tag fix && ")).toBeDefined();
      expect(await reason("fix", "HOME=/tmp ")).toBeDefined();
    },
    SLOW,
  );
});
