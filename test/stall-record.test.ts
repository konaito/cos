import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { timesOf, type Times } from "../src/server/awake.ts";
import { httpKind, STALL_MS, StallWatch, summarize, type Stall } from "../src/server/stalls.ts";
import { ROOT } from "./support.ts";

type Line = { type: string; ms?: number; cpuMs?: number; work?: { kind: string }[] };

const STOPPED_MS = 8_000;

let home: string;
const children: Bun.Subprocess[] = [];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cos-stall-record-"));
});
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill("SIGCONT");
    child.kill("SIGKILL");
    await child.exited;
  }
  rmSync(home, { recursive: true, force: true });
});

const linesOf = (file: string): Line[] => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Line) : []);
const stallsIn = (file: string) => linesOf(file).filter((line) => line.type === "stall");

async function until<T>(read: () => T | undefined | Promise<T | undefined>, limitMs = 20_000): Promise<T | undefined> {
  const started = performance.now();
  while (performance.now() - started < limitMs) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(50);
  }
  return undefined;
}

// 置き場も接続先も一時ディレクトリに向けた、本物のサーバー。
async function server(preload: string[] = []) {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  const space = join(home, "space");
  const child = Bun.spawn([process.execPath, "run", ...preload.flatMap((file) => ["--preload", file]), "src/server/index.ts"], {
    cwd: ROOT,
    env: { PATH: process.env.PATH!, HOME: home, COS_HOME: home, COS_SPACE: space, COS_PORT: String(port), CLAUDE_CONFIG_DIR: join(home, "claude"), STALL_BLOCK_MS: String(STOPPED_MS) },
    stdout: "ignore",
    stderr: "inherit",
  });
  children.push(child);
  const url = `http://127.0.0.1:${port}`;
  const state = await until(async () => fetch(`${url}/api/state`).then((response) => response.json() as Promise<{ space: string }>, () => undefined));
  expect(state?.space).toBe(space);
  // 起動した直後の処理を、止める区間に混ぜない。
  await Bun.sleep(2_500);
  return { child, url, file: join(home, "stalls", `${port}.jsonl`) };
}

describe("立てたサーバーの停止", () => {
  test("停止が無いまま終わらせても、起きていた長さが残る", async () => {
    const { child, file } = await server();
    child.kill("SIGTERM");
    await child.exited;
    expect(child.exitCode).toBe(0);
    expect(linesOf(file)).toMatchObject([{ type: "up" }]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  }, 60_000);

  test("SIGSTOP で止めた分が残り、CPU を使っていないと分かる。会話の ID やクエリは残らない", async () => {
    const { child, url, file } = await server();
    await fetch(`${url}/api/conversations/secret-conversation-id/log?after=0&token=secret-query`);
    // 混んだ Mac では起動の直後にも行が足されるので、止めた後に増えた行を見る。
    const before = stallsIn(file).length;
    child.kill("SIGSTOP");
    await Bun.sleep(STOPPED_MS);
    child.kill("SIGCONT");
    const stall = await until(() => stallsIn(file)[before], 5_000);
    expect(stall).toBeDefined();
    expect(stall!.ms).toBeGreaterThanOrEqual(STOPPED_MS - 500);
    expect(stall!.cpuMs).toBeLessThan(STOPPED_MS / 2);
    expect(readFileSync(file, "utf8")).not.toContain("secret");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  }, 60_000);

  test("主スレッドを塞いだ分が残り、していた処理の種類が分かる", async () => {
    const { child, file } = await server([join(ROOT, "test", "stall-block.ts")]);
    child.kill("SIGUSR2");
    const stall = await until(() => stallsIn(file).find((line) => line.work?.some((each) => each.kind === "test-block")), STOPPED_MS + 10_000);
    expect(stall).toBeDefined();
    expect(stall!.ms).toBeGreaterThanOrEqual(STOPPED_MS - 500);
    expect(stall!.cpuMs).toBeGreaterThan(300);
    expect(stall!.work?.[0]?.kind).toBe("test-block");
  }, 60_000);
});

// 時計の読みを試験で進める。番号は macOS の <time.h>。
function clocks() {
  const now = { up: 1_000, slept: 0 };
  const times = timesOf((id) => (id === 8 ? now.up : now.up + now.slept));
  return { now, times };
}

function watch(options: { times?: Times; maxBytes?: number } = {}) {
  const file = join(home, "stalls", "1.jsonl");
  return { file, watch: new StallWatch({ file, ...options }) };
}

describe("停止の記録", () => {
  test("寝ていた時間は、停止に数えない", async () => {
    const { now, times } = clocks();
    const { file, watch: stalls } = watch({ times });
    now.slept += 3_600_000;
    now.up += 1_000;
    stalls.tick();
    await stalls.flush();
    expect(stallsIn(file)).toEqual([]);
  });

  test("起きている間に空いた分だけを数え、空いた間に寝た長さは分けて残す", async () => {
    const { now, times } = clocks();
    const { file, watch: stalls } = watch({ times });
    now.up += STALL_MS - 1;
    stalls.tick();
    now.up += STALL_MS;
    now.slept += 60_000;
    stalls.tick();
    await stalls.flush();
    expect(stallsIn(file)).toMatchObject([{ ms: STALL_MS, sleptMs: 60_000 }]);
    expect(linesOf(file).filter((line) => line.type === "up")).toMatchObject([{ upMs: STALL_MS * 2 - 1 }]);
  });

  test("停止が無くても、起きていた長さを10分ごとに残す", async () => {
    const { now, times } = clocks();
    const { file, watch: stalls } = watch({ times });
    for (let i = 0; i < 601; i++) {
      now.up += 1_000;
      stalls.tick();
    }
    await stalls.flush();
    expect(linesOf(file)).toMatchObject([{ type: "up", upMs: 600_000 }]);
  });

  test("大きさの上限を超えたら前の1つだけを残す", async () => {
    const { now, times } = clocks();
    const { file, watch: stalls } = watch({ times, maxBytes: 2_000 });
    for (let i = 0; i < 100; i++) {
      now.up += STALL_MS;
      stalls.tick();
    }
    await stalls.flush();
    for (const each of [file, `${file}.1`]) expect(statSync(each).size).toBeLessThanOrEqual(2_000);
    expect(readdirSync(join(home, "stalls")).sort()).toEqual(["1.jsonl", "1.jsonl.1"]);
  });

  test("要求の種類には、決まった語だけが入る", () => {
    const at = (path: string) => httpKind("GET", `http://127.0.0.1:1${path}`);
    expect(at("/api/conversations/c-secret/log?after=0")).toBe("http GET conversations/log");
    expect(at("/api/files?path=/secret/a.png")).toBe("http GET files");
    expect(at("/api/secret/secret/secret")).toBe("http GET other");
    expect(at("/secret")).toBe("http GET page");
    expect(httpKind("secret", "http://127.0.0.1:1/api/state")).toBe("http OTHER state");
  });

  test("読むときは、待たされ方で分け、寝た時間をまたいだ分は率に入れない", () => {
    const stall = (over: Partial<Stall>): Stall => ({ type: "stall", at: "2027-01-01T00:00:00.000Z", pid: 1, ms: 10_000, sleptMs: 0, cpuMs: 100, majorFaults: 0, involuntarySwitches: 0, load: [1, 1, 1], freeMB: 1, rssMB: 1, work: [], ...over });
    const summary = summarize([
      stall({ cpuMs: 9_000, work: [{ kind: "attention", count: 1, totalMs: 9_000, maxMs: 9_000 }] }),
      stall({ work: [{ kind: "ps", count: 1, totalMs: 8_000, maxMs: 8_000 }] }),
      stall({ ms: 20_000 }),
      stall({ sleptMs: 5_000 }),
      stall({ sleptMs: 1 }),
      { type: "up", at: "2027-01-01T00:00:00.000Z", pid: 1, upMs: 7_200_000 },
    ]);
    expect(summary).toMatchObject({ upHours: 2, stalls: 4, perHour: 2, over15s: 1, acrossSleep: 1, by: { computing: 1, waiting: 1, notRunning: 2 } });
    expect(summary.kinds).toEqual([
      { kind: "attention", stalls: 1 },
      { kind: "ps", stalls: 1 },
    ]);
  });
});
