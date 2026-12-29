// 新しい版の試験とビルドは、bot が自分でマージできるコードも動かす。書ける場所を絞れていることを、本物の sandbox-exec で見る。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { confine, CONFINED } from "../scripts/update/confine.ts";

// 一時ディレクトリは書いてよい場所なので、そこには置かない。
describe.skipIf(process.env[CONFINED] !== undefined)("確かめの隔離", () => {
  let home = "";
  let place = { stage: "", scratch: "", home: "" };
  beforeAll(() => {
    home = realpathSync(mkdtempSync(join(homedir(), ".cos-confine-test-")));
    place = { stage: join(home, "update/stage"), scratch: join(home, "update/stage-home"), home };
    for (const dir of [join(place.stage, "node_modules/sdk"), join(place.stage, "dist"), place.scratch, join(home, "approvals"), join(home, "update/cache")]) mkdirSync(dir, { recursive: true });
    for (const file of ["config.json", "approvals/key", "update/cache/x", "update/stage/node_modules/sdk/index.js", "update/stage/package.json"]) writeFileSync(join(home, file), "元");
  });
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  const run = (...cmd: string[]) => Bun.spawnSync(confine(cmd, place), { cwd: place.stage, stdout: "pipe", stderr: "pipe" });

  test.each(["config.json", "approvals/key", "update/approval.json", "update/cache/x", "update/stage/node_modules/sdk/index.js", "update/stage/package.json"])("書けない: %s", (file) => {
    const before = existsSync(join(home, file));
    const code = run(process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(join(home, file))}, "x")`).exitCode;
    expect([code !== 0, existsSync(join(home, file))]).toEqual([true, before]);
    if (before) expect(readFileSync(join(home, file), "utf8")).toBe("元");
  });

  test("子のプロセスからも書けず、隔離の外で動かす道具も使えない", () => {
    run("/bin/sh", "-c", `(echo x > ${home}/config.json) & wait`);
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe("元");
    expect(run("/bin/launchctl", "version").exitCode).not.toBe(0);
  });

  test("合格の控えの鍵は読めない", () => {
    expect(run("/bin/cat", join(home, "approvals/key")).stdout.toString()).toBe("");
  });

  test("取り出した版までの途中のフォルダは一覧だけ読め、ほかのフォルダは一覧も読めない", () => {
    const list = (dir: string) => run("/bin/ls", join(home, dir)).stdout.toString();
    expect([list(""), list("update")]).toEqual([expect.stringContaining("config.json"), expect.stringContaining("stage-home")]);
    expect([list("approvals"), list("update/cache")]).toEqual(["", ""]);
    expect(run("/bin/cat", join(home, "config.json")).stdout.toString()).toBe("");
  });

  test("ビルドの出力と一時の置き場には書け、取り出した版は読める", () => {
    const result = run("/bin/sh", "-c", `echo a > dist/a && echo b > ${place.scratch}/b && cat package.json && ps -o pid= -p $$`);
    expect([result.exitCode, result.stdout.toString()]).toEqual([0, expect.stringContaining("元")]);
  });
});
