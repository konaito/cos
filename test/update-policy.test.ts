import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AUTO_SERVER, waitingPaths, type Change } from "../scripts/update/policy.ts";
import { mergeableInOwnRepo } from "../src/server/authority.ts";
import { ROOT } from "./support.ts";

const modified = (path: string): Change => ({ status: "M", path, oldMode: "100644", newMode: "100644" });
const waits = (change: Change, before = "", after = "") => waitingPaths([change], (side) => (side === "old" ? before : after)).length === 1;

describe("自動で反映する差分", () => {
  test.each(["README.md", "docs/design.md", "src/web/app/App.tsx", "src/server/display.ts", "src/server/links.ts", "src/shared/views.ts", "test/crew.test.ts", "bun.lock"])("自動: %s", (path) => {
    expect(waits(modified(path))).toBe(false);
  });

  test.each([
    ".claude/agents/implementer.md",
    ".claude/agents/cos.md",
    "src/server/approvals.ts",
    "src/server/claude.ts",
    "src/server/crew.ts",
    "src/server/app.ts",
    "src/server/ledger.ts",
    "src/server/records.ts",
    "src/server/slots.ts",
    "src/server/gate.ts",
    "src/server/updatefiles.ts",
    "src/server/http.ts",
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
    expect(waits({ status: "A", path: "src/web/new.ts", oldMode: "000000", newMode: "100644" })).toBe(true);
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

  test("自動にするサーバーのファイルは、bot がマージしてよい範囲を超えない", () => {
    expect(AUTO_SERVER.filter((name) => !mergeableInOwnRepo(`src/server/${name}.ts`))).toEqual([]);
  });

  test("自動にするサーバーのファイルは、柵のコードから読み込まれていない", () => {
    const fences = ["access", "approvals", "authority", "guard", "devguard", "readonly", "memory", "trust", "trackerguard", "delegation", "updateguard", "gate"];
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = readFileSync(join(ROOT, file), "utf8");
      for (const [, path] of source.matchAll(/^(?:import|export) (?!type )[^;]*?from "(\.[^"]+)"/gm)) visit(join(file, "..", path!));
    };
    for (const name of fences) visit(`src/server/${name}.ts`);
    expect(AUTO_SERVER.filter((name) => seen.has(`src/server/${name}.ts`))).toEqual([]);
  });
});
