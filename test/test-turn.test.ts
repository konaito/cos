// 全部の試験の順番待ち。作り物のプロジェクトで本物の bun test を流し、順番の置き場も作り物にする。
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isWholeRun } from "../scripts/lib/test-turn.ts";
import { CONFINED } from "../scripts/update/confine.ts";
import { ROOT } from "./support.ts";

const top = mkdtempSync(join(tmpdir(), "cos-turn-"));
const project = join(top, "project");
const log = join(top, "log");
mkdirSync(join(project, "test"), { recursive: true });
writeFileSync(join(project, "bunfig.toml"), `[test]\nroot = "test"\npreload = [${JSON.stringify(join(ROOT, "scripts/test-preload.ts"))}]\n`);
const body = (name: string) => `import { test } from "bun:test";
import { appendFileSync } from "node:fs";
test("${name}", async () => {
  appendFileSync(${JSON.stringify(log)}, "begin " + process.pid + "\\n");
  await Bun.sleep(300);
  appendFileSync(${JSON.stringify(log)}, "end " + process.pid + "\\n");
});
`;
for (const name of ["one", "two"]) writeFileSync(join(project, "test", `${name}.test.ts`), body(name));

const running: Bun.Subprocess[] = [];
afterEach(() => {
  for (const child of running.splice(0)) child.kill("SIGKILL");
  rmSync(log, { force: true });
});
afterAll(() => rmSync(top, { recursive: true, force: true }));

// 隔離の中で流していても、待つ側の動きを見られるように、印を外す。
const env = (turn: string, more: Record<string, string> = {}) => {
  const { [CONFINED]: _, ...rest } = process.env;
  return { ...rest, COS_TEST_TURN_FILE: join(top, turn), ...more };
};

function start(cmd: string[], turn: string, more?: Record<string, string>) {
  const child = Bun.spawn([process.execPath, ...cmd], { cwd: project, env: env(turn, more), stdout: "pipe", stderr: "pipe" });
  running.push(child);
  let err = "";
  const read = (async () => {
    for await (const chunk of child.stderr) err += Buffer.from(chunk).toString();
  })();
  const said = async (word: string) => {
    while (!err.includes(word)) {
      if (child.exitCode !== null) throw new Error(`「${word}」を出さずに終わった: ${err}`);
      await Bun.sleep(20);
    }
  };
  const done = async () => {
    const code = await child.exited;
    await read;
    return { code, err };
  };
  return { child, said, done };
}

// 順番を持ったまま動き続けるプロセス。
async function holder(turn: string) {
  const script = `const { takeTurn } = await import(${JSON.stringify(join(ROOT, "scripts/lib/test-turn.ts"))}); takeTurn(); console.error("持った"); setInterval(() => {}, 1000);`;
  const held = start(["-e", script], turn);
  await held.said("持った");
  return held.child;
}

const WAITING = "順番を待っています";
const SLOW = 30_000;

describe("全部の試験の順番", () => {
  test(
    "持ち手がいる間は待ち、持ち手を kill -9 すると始まる",
    async () => {
      const held = await holder("killed");
      const run = start(["test"], "killed");
      await run.said(WAITING);
      expect(() => readFileSync(log)).toThrow();
      held.kill("SIGKILL");
      const { code, err } = await run.done();
      expect([code, err]).toEqual([0, expect.stringContaining("順番が来た")]);
    },
    SLOW,
  );

  test(
    "同時に流した2本は、重ならずに順に流れる",
    async () => {
      const results = await Promise.all([start(["test"], "pair").done(), start(["test"], "pair").done()]);
      expect(results.map(({ code }) => code)).toEqual([0, 0]);
      const pids = readFileSync(log, "utf8").trim().split("\n").map((line) => line.split(" ")[1]);
      expect(pids).toEqual([...Array(4).fill(pids[0]), ...Array(4).fill(pids[4])]);
      expect(pids[0]).not.toBe(pids[4]);
    },
    SLOW,
  );

  test.each([
    ["ファイルを指定した試験", ["test", "test/one.test.ts"], {}],
    ["名前の一部でファイルを絞った試験", ["test", "two"], {}],
    ["更新役と同じく、隔離の印がある試験", ["test"], { [CONFINED]: "1" }],
  ] as [string, string[], Record<string, string>][])(
    "持ち手がいても待たない: %s",
    async (_name, cmd, more) => {
      await holder("skip");
      const { code, err } = await start(cmd, "skip", more).done();
      expect(code).toBe(0);
      expect(err).not.toContain(WAITING);
    },
    SLOW,
  );

  test(
    "--isolate は preload を流し直すが、自分の順番を待たない",
    async () => {
      const { code, err } = await start(["test", "--isolate"], "isolate").done();
      expect(code).toBe(0);
      expect(err).not.toContain(WAITING);
    },
    SLOW,
  );

  test(
    "順番の置き場を開けないときは、待たずに流す",
    async () => {
      const { code, err } = await start(["test"], "missing/turn").done();
      expect([code, err]).toEqual([0, expect.stringContaining("待たずに流します")]);
    },
    SLOW,
  );
});

describe("全部と一部の見分け", () => {
  test.each([[[]], [["-t", "one"]], [["--timeout", "1000", "--bail"]], [["--reporter=junit", "--reporter-outfile", "a.xml"]], [["test"]], [["./test/"]], [[".test."]], [["one", "two"]]])("全部: %j", (args) => {
    expect(isWholeRun(args, project)).toBe(true);
  });

  test.each([[["one"]], [["test/one.test.ts"]], [["./test/two.test.ts", "-t", "two"]], [[join(project, "test/one.test.ts")]], [["--watch"]], [["--test-worker", "--isolate"]]])("全部ではない: %j", (args) => {
    expect(isWholeRun(args, project)).toBe(false);
  });
});
