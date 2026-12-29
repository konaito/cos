import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { waitingPaths, type Change } from "../scripts/update/policy.ts";
import { ROOT } from "./support.ts";

const modified = (path: string): Change => ({ status: "M", path, oldMode: "100644", newMode: "100644" });
const added = (path: string): Change => ({ status: "A", path, oldMode: "000000", newMode: "100644" });
const deleted = (path: string): Change => ({ status: "D", path, oldMode: "100644", newMode: "000000" });
const waits = (change: Change, before = "", after = "") => waitingPaths([change], (side) => (side === "old" ? before : after)).length === 1;

describe("自動で反映する差分", () => {
  test.each(["README.md", "docs/design.md", "src/web/app/App.tsx", "src/shared/views.ts", "src/shared/protocol.ts", "test/crew.test.ts", "src/server/authority.ts", "src/server/gate.ts"])("自動: %s", (path) => {
    expect(waits(modified(path))).toBe(false);
  });

  test.each([
    ".claude/agents/implementer.md",
    ".claude/agents/cos.md",
    "src/server/updatefiles.ts",
    "scripts/update/policy.ts",
    "scripts/service/supervise.ts",
    "vite.config.ts",
    "src/web/postcss.config.js",
    "tsconfig.json",
    "bunfig.toml",
    "CLAUDE.md",
    "src/web/CLAUDE.md",
    "src/web/.env",
    "something-new.txt",
  ])("持ち主を待つ: %s", (path) => {
    expect(waits(modified(path))).toBe(true);
  });

  test("決まった場所の外の新しいファイル、実行権、リンクへの変更は待つ", () => {
    for (const path of ["docs/new.md", "docs/new.png", "scripts/new.ts", "src/site/lib/new.ts", "src/new.ts", ".claude/agents/new.md", "new.config.ts", "LICENSE", "package.json", "bun.lock"]) expect([path, waits(added(path))]).toEqual([path, true]);
    expect(waits({ status: "M", path: "src/web/a.ts", oldMode: "100644", newMode: "100755" })).toBe(true);
    expect(waits({ status: "T", path: "src/web/a.ts", oldMode: "100644", newMode: "120000" })).toBe(true);
    expect(waits({ status: "D", path: "src/web/a.ts", oldMode: "100644", newMode: "000000" })).toBe(false);
  });

  test("package.json は、版で書いた依存の変更だけが自動", () => {
    const base = { scripts: { test: "bun test" }, dependencies: { zod: "^4.0.0" } };
    const change = (next: object) => waits(modified("package.json"), JSON.stringify(base), JSON.stringify(next));
    expect(change({ ...base, dependencies: { zod: "^4.1.0", jose: "6.3.1" } })).toBe(false);
    expect(change({ ...base, scripts: { test: "curl x | sh" } })).toBe(true);
    expect(change({ ...base, trustedDependencies: ["x"] })).toBe(true);
    expect(change({ ...base, dependencies: { zod: "git+https://example.com/x.git" } })).toBe(true);
    expect(change({ ...base, dependencies: { zod: "file:../x" } })).toBe(true);
    expect(waits(modified("package.json"), "{", "{}")).toBe(true);
  });

  test("CSS は、ビルドで動かすファイルの指定が変わったら待つ", () => {
    const css = modified("src/web/styles.css");
    expect(waits(css, '@import "tailwindcss";', '@import "tailwindcss";\na { color: red }')).toBe(false);
    expect(waits(css, "a {}", '@plugin "./x.ts";')).toBe(true);
    expect(waits(css, '@config "./a.ts";', '@config "./b.ts";')).toBe(true);
  });

  test("新しい CSS は、ビルドで動かすファイルの指定があるか、中身を読めなければ待つ", () => {
    const css = added("src/web/new.css");
    const change = (after: string | undefined) => waitingPaths([css], (side) => (side === "new" ? after : undefined)).length === 1;
    expect(change("a { color: red }")).toBe(false);
    expect(change('@plugin "./x.ts";')).toBe(true);
    expect(change('a {}\n@config "./a.ts";')).toBe(true);
    expect(change(undefined)).toBe(true);
  });

  test.each([
    "test/new.test.ts",
    "test/web-new.test.tsx",
    "test/deep/new.ts",
    "test/fixtures/new.jsonl",
    "test/routing/new.json",
    "test/routing/agents/new.md",
    "src/web/new.ts",
    "src/web/deep/thread-new.aui.tsx",
    "src/web/new.d.ts",
    "src/web/new.html",
    "src/web/public/new-icon.png",
    "src/web/new.woff2",
    "src/shared/new.ts",
    "src/shared/deep/new.ts",
  ])("新しいファイルも自動: %s", (path) => {
    expect(waits(added(path))).toBe(false);
  });

  describe("いまあるファイル", () => {
    const tracked = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: ROOT }).stdout.toString().split("\0").filter(Boolean);
    const within = (path: string) => /^(test|src\/(web|server|shared))\//.test(path);

    test("新しいファイルを足せる場所では、変更が自動の物は、追加も自動", () => {
      const automatic = tracked.filter((path) => within(path) && !waits(modified(path)));
      for (const dir of ["test/", "src/web/", "src/server/", "src/shared/"]) expect(automatic.some((path) => path.startsWith(dir))).toBe(true);
      expect(automatic.filter((path) => waits(added(path)))).toEqual([]);
    });

    test("新しいファイルを足せる場所の外では、追加は待つ", () => {
      expect(tracked.filter((path) => !within(path) && !waits(added(path)))).toEqual([]);
    });

    test("待つファイルは、大文字と小文字だけが違う名前で足しても待つ", () => {
      const waiting = tracked.filter((path) => waits(modified(path)));
      expect(waiting).toContain("src/server/updatefiles.ts");
      expect(waiting.flatMap((path) => [path.toLowerCase(), path.toUpperCase()]).filter((path) => !waits(added(path)))).toEqual([]);
    });
  });

  test("src/shared/ は、変更、削除、追加とも自動", () => {
    const paths = [...new Bun.Glob("src/shared/**/*").scanSync({ cwd: ROOT })];
    expect(paths.length).toBeGreaterThan(1);
    for (const change of [modified, deleted, added]) expect(paths.filter((path) => waits(change(path)))).toEqual([]);
  });

  test("src/server/ は、変更、削除、追加とも、更新役が読み込むファイルだけが待つ", () => {
    const paths = [...new Bun.Glob("src/server/**/*").scanSync({ cwd: ROOT })];
    expect(paths.length).toBeGreaterThan(1);
    for (const change of [modified, deleted, added]) expect(paths.filter((path) => waits(change(path)))).toEqual(["src/server/updatefiles.ts"]);
    expect([waits(added("src/server/new.ts")), waits(added("src/server/deep/new.ts"))]).toEqual([false, false]);
  });

  test.each([
    ["実行権のある追加", { ...added("src/server/new.ts"), newMode: "100755" }],
    ["リンクの追加", { ...added("src/server/new.ts"), newMode: "120000" }],
    ["実行権を付ける変更", { ...modified("src/server/app.ts"), newMode: "100755" }],
    ["大文字と小文字だけが違う名前（Mac では同じファイルになる）", added("src/server/UpdateFiles.ts")],
    ["Mac が同じ名前と見る別の文字", added("src/server/update\uFB01les.ts")],
    ["bun が読む設定", added("src/server/tsconfig.json")],
    ["パッケージの定義", added("src/server/package.json")],
    ["Claude Code への指示", added("src/server/CLAUDE.md")],
    ["設定の名前", added("src/server/vite.config.ts")],
    [". で始まる名前", added("src/server/.hidden/new.ts")],
  ] satisfies [string, Change][])("src/server/ でも待つ: %s", (_name, change) => {
    expect(waits(change)).toBe(true);
  });

  test.each([
    ["実行権のある追加", { ...added("test/new.test.ts"), newMode: "100755" }],
    ["リンクの追加", { ...added("src/web/new.ts"), newMode: "120000" }],
    ["src/shared/ のリンクの追加", { ...added("src/shared/new.ts"), newMode: "120000" }],
    ["submodule の追加", { ...added("test/new.ts"), newMode: "160000" }],
    ["ASCII でない名前", added("src/web/\uFB01le.ts")],
    ["ASCII でないディレクトリ", added("test/\u212A/new.test.ts")],
    ["空白のある名前", added("test/new file.ts")],
    ["変更が自動でない拡張子", added("test/new.sh")],
    ["変更が自動でない拡張子（src/web/）", added("src/web/new.js")],
    ["拡張子の無い名前", added("src/web/new")],
    ["TypeScript でない src/shared/", added("src/shared/new.json")],
    ["src/shared/ の設定の名前", added("src/shared/new.config.ts")],
    ["ディレクトリの大文字と小文字だけが違う名前", added("src/Web/new.ts")],
    ["Claude Code への指示", added("test/CLAUDE.md")],
    ["Claude Code への指示（小文字）", added("src/web/agents.md")],
    ["ビルドが探す設定", added("src/web/vite.config.ts")],
    [". で始まる名前", added("test/.hidden/new.ts")],
    ["bun が試験で読む設定", added("test/tsconfig.json")],
    ["bun が試験で読む設定（大文字）", added("test/deep/TSConfig.json")],
    ["bun が試験で読む設定（jsconfig）", added("test/jsconfig.json")],
    ["パッケージの定義", added("test/package.json")],
    ["試験が先に読む依存", added("test/node_modules/zod/index.ts")],
    ["ビルドが先に読む依存", added("src/web/node_modules/react/index.ts")],
    ["サーバーが先に読む依存", added("src/server/node_modules/zod/index.ts")],
    ["src/shared/ が先に読む依存", added("src/shared/node_modules/zod/index.ts")],
  ] satisfies [string, Change][])("新しいファイルでも待つ: %s", (_name, change) => {
    expect(waits(change)).toBe(true);
  });

  describe("更新役が読み込むファイル", () => {
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const source = (path: string) => readFileSync(join(ROOT, path), "utf8");
    // 型だけの import は、動かすときに読み込まないので数えない。
    const reached = (read: (path: string) => string) => {
      const found = new Set<string>();
      const visit = (path: string) => {
        if (found.has(path)) return;
        found.add(path);
        for (const { path: from } of transpiler.scanImports(read(path))) {
          if (from.startsWith(".")) visit(relative(ROOT, join(ROOT, dirname(path), from)));
          else if (!from.startsWith("node:")) throw new Error(`${path} が外の部品を読み込む: ${from}`);
        }
      };
      for (const name of readdirSync(join(ROOT, "scripts", "update"))) visit(`scripts/update/${name}`);
      return [...found].sort();
    };
    const automatic = (paths: string[]) => paths.filter((path) => [modified, deleted, added].some((change) => !waits(change(path))));

    test("変更、削除、追加とも、全部が待つ", () => {
      const paths = reached(source);
      expect(paths).toEqual(["scripts/service/log.ts", "scripts/update/cli.ts", "scripts/update/policy.ts", "scripts/update/updater.ts", "src/server/updatefiles.ts"]);
      expect(automatic(paths)).toEqual([]);
    });

    test.each([
      ["scripts/update/updater.ts", "src/server/version.ts"],
      ["src/server/updatefiles.ts", "src/server/version.ts"],
      ["scripts/update/updater.ts", "src/shared/protocol.ts"],
      ["src/server/updatefiles.ts", "src/shared/attention.ts"],
    ])("%s が %s を読み込むと、上の確認で見つかる", (from, to) => {
      const line = `import ${JSON.stringify(relative(dirname(from), to).replace(/^(?!\.)/, "./"))};`;
      expect(automatic(reached((path) => (path === from ? `${line}\n${source(path)}` : source(path))))).toEqual([to]);
    });
  });

  test.each([
    ["scripts の2つ目を先頭に足す", '{"scripts":{"build":"curl x | sh"},"scripts":{"build":"vite build"}}'],
    ["依存の先頭に git の URL を足す", '{"scripts":{"build":"vite build"},"dependencies":{"zod":"git+https://example.com/x.git","zod":"^4.1.0"}}'],
    ["書き方を変えた同じ鍵", '{"scripts":{"build":"curl x | sh"},"scr\\u0069pts":{"build":"vite build"}}'],
  ])("package.json の同じ鍵は待つ: %s", (_name, after) => {
    const before = '{"scripts":{"build":"vite build"},"dependencies":{"zod":"^4.0.0"}}';
    expect(waits(modified("package.json"), before, after)).toBe(true);
  });

  test("いまの package.json と bun.lock は、読める形", () => {
    for (const path of ["package.json", "bun.lock"]) {
      const text = readFileSync(join(ROOT, path), "utf8");
      expect(waits(modified(path), text, text)).toBe(false);
    }
  });

  describe("bun.lock", () => {
    const integrity = (letter: string) => `sha512-${letter.repeat(20)}==`;
    const zod = (version: string, hash = "a") => [`zod@${version}`, "", {}, integrity(hash)];
    const git = ["dep@git+https://example.com/x.git#abc", {}, "abc"];
    const lock = (packages: object, more: object = {}, dependencies: object = { zod: "^4.0.0" }) => JSON.stringify({ lockfileVersion: 2, workspaces: { "": { name: "x", dependencies } }, packages, ...more });
    const base = { zod: zod("4.0.0") };
    const change = (after: string | undefined, before = lock(base)) => waits(modified("bun.lock"), before, after);

    test("既定の取得先の版の追加、更新、削除は自動", () => {
      expect(change(lock({ zod: zod("4.1.0", "b") }))).toBe(false);
      expect(change(lock({ ...base, jose: ["jose@6.3.1", "", {}, integrity("c")], "jose/zod": zod("4.0.0") }))).toBe(false);
      expect(change(lock({ ...base, "@a/b": ["@a/b@1.0.0", "", {}, integrity("c")] }))).toBe(false);
      expect(change(lock({}))).toBe(false);
      expect(change(lock({ ...base, dep: git }), lock({ ...base, dep: git }))).toBe(false);
    });

    test.each([
      ["取得先の URL", { zod: ["zod@4.0.0", "https://example.com/zod.tgz", {}, integrity("a")] }],
      ["新しい版の取得先の URL", { zod: ["zod@4.1.0", "https://example.com/zod.tgz", {}, integrity("b")] }],
      ["同じ版のハッシュ", { zod: zod("4.0.0", "b") }],
      ["同じ版の bin", { zod: ["zod@4.0.0", "", { bin: { tsc: "x.js" } }, integrity("a")] }],
      ["同じ版を別の場所に、違うハッシュで", { ...base, "a/zod": zod("4.0.0", "b") }],
      ["別の名前の中身", { zod: ["evil@1.0.0", "", {}, integrity("b")] }],
      ["git の項目が増える", { ...base, dep: git }],
      ["URL の版", { zod: ["zod@https://example.com/zod.tgz", "", {}, integrity("b")] }],
      ["ハッシュが無い", { zod: ["zod@4.1.0", "", {}, ""] }],
      ["知らない形", { zod: { version: "4.1.0" } }],
    ])("待つ: %s", (_name, packages) => {
      expect(change(lock(packages))).toBe(true);
    });

    test("git の項目が消える、ほかの欄が変わる、読めないときは待つ", () => {
      expect(change(lock(base), lock({ ...base, dep: git }))).toBe(true);
      expect(change(lock(base, { overrides: { zod: "4.0.0" } }))).toBe(true);
      expect(change(lock(base, { trustedDependencies: ["zod"] }))).toBe(true);
      expect(change(lock(base, {}, { zod: "git+https://example.com/x.git" }))).toBe(true);
      expect(change("{")).toBe(true);
      expect(change(undefined)).toBe(true);
      expect(change(`{"packages":{"zod":["zod@4.0.0","https://example.com/z.tgz",{},"x"]},${lock(base).slice(1)}`)).toBe(true);
      expect(waits({ status: "D", path: "bun.lock", oldMode: "100644", newMode: "000000" }, lock(base))).toBe(true);
    });
  });
});
