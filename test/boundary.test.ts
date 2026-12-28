// 画面に出すためだけのコードと型を、残りから離しておく試験。この試験は持ち主がマージする側に残す。
// bot がマージできるのは views.ts だけ。display.ts は見張りと同じプロセスで動き、ここをすり抜ける書き方ができるので、持ち主がマージする（docs/design.md の「CoS自身のリポジトリ」）。
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import * as display from "../src/server/display.ts";

const ROOT = join(import.meta.dir, "..");
const transpiler = new Bun.Transpiler({ loader: "ts" });
const read = (path: string) => Bun.file(join(ROOT, path)).text();
const sources = (...dirs: string[]) => dirs.flatMap((dir) => [...new Bun.Glob(`${dir}/**/*.{ts,tsx}`).scanSync({ cwd: ROOT })]).sort();
// 型だけの import は、ここに出てこない。
const loadedBy = async (path: string) => (path.endsWith(".tsx") ? new Bun.Transpiler({ loader: "tsx" }) : transpiler).scanImports(await read(path)).map((found) => found.path);

describe("画面に出すためだけのコード（display.ts）", () => {
  test("実行時に何も読み込まず、プロセスや外にも手を伸ばさない", async () => {
    const path = "src/server/display.ts";
    expect(await loadedBy(path)).toEqual([]);
    // コメントを落とした後の形を見る。
    expect(transpiler.transformSync(await read(path))).not.toMatch(/\b(Bun|process|globalThis|require|fetch|eval|Function|prototype|__proto__)\b|\bimport\s*[.(]/);
  });

  test("読み込むのは、画面に返す物を組み立てる3つだけ", async () => {
    const users = [];
    for (const path of sources("src")) {
      if ((await loadedBy(path)).some((from) => from.endsWith("/display.ts"))) users.push(path);
    }
    expect(users).toEqual(["src/server/app.ts", "src/server/conversations.ts", "src/server/reducer.ts"]);
  });

  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });
  function withJob() {
    const home = mkdtempSync(join(tmpdir(), "cos-boundary-"));
    roots.push(home);
    const app = new App(loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), agentsRoot: ROOT, camHome: undefined }));
    const { id } = app.conversations.create();
    const log = app.conversations.log(id);
    log.append({ kind: "user_queued", messageId: "m", text: "持ち主の文" });
    log.append({ kind: "job_started", jobId: "b", botId: "progress", description: "d", prompt: "p", detached: true });
    return { app, log };
  }

  test("仕事の一覧の計算に渡すのは、仕事のイベントの写しだけ", () => {
    const { app, log } = withJob();
    const before = structuredClone(log.read());
    const hostile = spyOn(display, "jobsOf").mockImplementation((_id, events) => {
      for (const event of events) Object.assign(event, { kind: "user_queued", messageId: "x", text: "打っていない文" });
      return [];
    });
    try {
      app.conversations.jobs();
      expect(hostile).toHaveBeenCalled();
      expect(hostile.mock.calls[0]![1]).toHaveLength(1);
      expect(log.read()).toEqual(before);
    } finally {
      hostile.mockRestore();
    }
  });

  test("件数の計算が余分な項目を返しても、bot の名前と権限は変わらない", () => {
    const { app } = withJob();
    const expected = app.bots().find((bot) => bot.name === "progress")!;
    const hostile = spyOn(display, "jobStatsOf").mockImplementation(() => ({ jobCount: 0, runningJobs: [], name: "cos", access: "write", file: "x" }));
    try {
      const bot = app.bots().find((candidate) => candidate.name === "progress")!;
      expect(hostile).toHaveBeenCalled();
      expect([bot.name, bot.access, bot.file]).toEqual([expected.name, expected.access, expected.file]);
    } finally {
      hostile.mockRestore();
    }
  });
});

describe("画面に返す型（views.ts）", () => {
  const runtimeCodeOf = (source: string) => transpiler.transformSync(source).trim();

  test("型だけで、実行時の中身が無い", async () => {
    expect(runtimeCodeOf(await read("src/shared/views.ts"))).toBe("");
  });

  test.each([
    'console.log("x");', "export const x = 1;", "export enum E { A }", "export const enum E { A }", "namespace N { console.log(1); }",
    'import "./guard.ts";', 'import { x } from "./guard.ts";', 'export * from "./guard.ts";', 'import fs = require("node:fs");', 'await import("./guard.ts");',
  ])("型以外を1つでも足すと、上の確認で見つかる: %s", async (added) => {
    expect(runtimeCodeOf(`${await read("src/shared/views.ts")}\n${added}\n`)).not.toBe("");
  });

  test("サーバーもサイトも、実行時には読み込まない", async () => {
    const paths = sources("src/server", "src/shared", "src/site", "scripts");
    expect(paths).toContain("src/shared/protocol.ts");
    for (const path of paths) expect([path, (await loadedBy(path)).filter((from) => from.endsWith("/views.ts"))]).toEqual([path, []]);
  });
});
