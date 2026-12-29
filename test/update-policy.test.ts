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
  test.each(["README.md", "docs/design.md", "src/web/app/App.tsx", "src/shared/views.ts", "test/crew.test.ts", "src/server/authority.ts", "src/server/gate.ts"])("自動: %s", (path) => {
    expect(waits(modified(path))).toBe(false);
  });

  test.each([
    ".claude/agents/implementer.md",
    ".claude/agents/cos.md",
    "src/server/updatefiles.ts",
    "src/shared/protocol.ts",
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

  test("新しいファイル、実行権、リンクへの変更は待つ", () => {
    for (const path of ["src/web/new.ts", "src/shared/new.ts", "test/new.test.ts", "docs/new.md", "scripts/new.ts"]) expect([path, waits(added(path))]).toEqual([path, true]);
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

  test("src/server/ は、変更、削除、追加とも、更新役が読み込むファイルだけが待つ", () => {
    const paths = readdirSync(join(ROOT, "src", "server"), { recursive: true }).map((name) => `src/server/${String(name)}`);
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

    test.each(["scripts/update/updater.ts", "src/server/updatefiles.ts"])("%s が別のサーバーのコードを読み込むと、上の確認で見つかる", (from) => {
      const line = from.startsWith("src/") ? 'import "./version.ts";' : 'import "../../src/server/version.ts";';
      expect(automatic(reached((path) => (path === from ? `${line}\n${source(path)}` : source(path))))).toEqual(["src/server/version.ts"]);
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
