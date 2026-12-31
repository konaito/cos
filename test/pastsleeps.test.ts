import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { pastSleepsOf, samplesOf, type Span } from "../src/server/display.ts";
import type { LogEvent, PersistedBody } from "../src/shared/protocol.ts";

const MIN = 60_000;
const at = (minutes: number) => new Date(minutes * MIN).toISOString();
const sleep = (from: number, to: number): Span => [from * MIN, to * MIN];

const started = (minute: number, jobId = "a"): [number, PersistedBody] => [minute, { kind: "job_started", jobId, botId: "w", description: "d", prompt: "p", detached: true }];
const told = (minute: number): [number, PersistedBody] => [minute, { kind: "job_message", jobId: "a", text: "続き" }];
const resumed = (minute: number): [number, PersistedBody] => [minute, { kind: "job_resumed", jobId: "a" }];
// 前の版は、飛んだ分から刻みの5秒を引いた値を、起きた直後に書いた。
const slept = (wake: number, minutes: number): [number, PersistedBody] => [wake, { kind: "job_slept", jobId: "a", ms: minutes * MIN - 5_000 }];
// いまの版は、寝た長さをそのまま、起きてから刻み1回分（5秒）以内に書く。
const sleptExact = (wake: number, minutes: number): [number, PersistedBody] => [wake + 5 / 60, { kind: "job_slept", jobId: "a", ms: minutes * MIN }];
const finished = (minute: number, minutes: number, jobId = "a"): [number, PersistedBody] => [minute, { kind: "job_finished", jobId, botId: "w", status: "done", reply: "", durationMs: minutes * MIN }];
const log = (...entries: [number, PersistedBody][]) => entries.map(([minute, body], index) => ({ ...body, seq: index + 1, at: at(minute) }) as LogEvent);
const minutesOf = (events: LogEvent[], sleeps: Span[]) => samplesOf(events, sleeps).map(({ ms }) => Math.round((ms / MIN) * 10) / 10);

describe("過去のスリープを、見本の所要時間から引く", () => {
  test("job_slept の無い前の記録は、区間が実行と重なる分を引く", () => {
    const events = log(started(0), finished(100, 100));
    expect(minutesOf(events, [sleep(20, 50), sleep(90, 130), sleep(200, 300)])).toEqual([60]);
    expect(minutesOf(events, [])).toEqual([100]);
  });

  test("job_slept がある仕事は、同じ区間を二重に引かない", () => {
    const events = log(started(0), slept(50, 30), finished(100, 70.1));
    expect(minutesOf(events, [sleep(20.05, 49.95)])).toEqual([70.1]);
  });

  test("いまの形の job_slept も、同じ区間を二重に引かない", () => {
    const events = log(started(0), sleptExact(50, 30), finished(100, 70));
    expect(minutesOf(events, [sleep(20, 50)])).toEqual([70]);
  });

  test("前の形といまの形の job_slept が混ざっても、二重に引かない", () => {
    const events = log(started(0), slept(40, 10), sleptExact(80, 20), finished(100, 70.1));
    expect(minutesOf(events, [sleep(30.05, 39.95), sleep(60, 80)])).toEqual([70.1]);
  });

  test("反映をまたいだ仕事は、job_slept の無い前の分だけを引く", () => {
    const events = log(started(0), slept(80, 30), finished(100, 70.1));
    expect(minutesOf(events, [sleep(10, 30), sleep(50.05, 79.95)])).toEqual([50.1]);
  });

  test("job_slept が無くても、所要時間に入っていない区間は引かない", () => {
    expect(minutesOf(log(started(0), finished(100, 70)), [sleep(20, 50)])).toEqual([70]);
    expect(minutesOf(log(started(0), finished(100, 100)), [sleep(20, 20.5)])).toEqual([99.5]);
  });

  test("止めていた間が長ければ、重なりからその分を除いて引く", () => {
    expect(minutesOf(log(started(0), finished(100, 80)), [sleep(10, 60)])).toEqual([50]);
  });

  test("続きの実行は job_resumed から数える", () => {
    const events = log(started(0), finished(10, 10), told(500), resumed(500), finished(560, 60));
    expect(minutesOf(events, [sleep(100, 400), sleep(510, 530)])).toEqual([10, 40]);
  });

  test("終わり際の文を読む続きは、実行ごとに引いて足す", () => {
    const events = log(started(0), finished(100, 100), resumed(200), finished(230, 30));
    expect(minutesOf(events, [sleep(10, 40), sleep(120, 180), sleep(210, 220)])).toEqual([90]);
  });

  test("引いても0以下にしない", () => {
    expect(samplesOf(log(started(0), finished(10, 10)), [sleep(-5, 30)]).map(({ ms }) => ms)).toEqual([1]);
  });
});

describe("過去のスリープのファイル", () => {
  test("重なる区間と順番の違う区間は、まとめる", () => {
    expect(pastSleepsOf({ sleeps: [[50, 70], [10, 20], [15, 30], [30, 40]] })).toEqual([[10, 40], [50, 70]]);
  });

  test.each([[null], [1], ["x"], [[]], [{}], [{ sleeps: {} }], [{ sleeps: [[1]] }], [{ sleeps: [["1", "2"]] }], [{ sleeps: [[2, 1]] }], [{ sleeps: [[1, 2], null] }], [{ sleeps: [[1, 2, 3]] }]])("形が違えば使わない: %j", (value) => {
    expect(pastSleepsOf(value)).toBeUndefined();
  });

  const home = mkdtempSync(join(tmpdir(), "cos-pastsleeps-"));
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  const app = new App(loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), agentsRoot: join(import.meta.dir, ".."), camHome: undefined }));
  const { id } = app.conversations.create();
  for (let index = 0; index < 5; index++) {
    for (const [minute, body] of [started(index * 100, `b${index}`), finished(index * 100 + 10, 10, `b${index}`)]) app.conversations.log(id).append(body, at(minute));
  }
  const file = join(home, "past-sleeps.json");
  const median = () => app.conversations.estimate("w", false).medianMs! / MIN;
  const covering = JSON.stringify({ sleeps: [sleep(0, 4), sleep(100, 104), sleep(200, 204)] });

  test("置けば次の集計から引き、消せば戻る", () => {
    expect(median()).toBe(10);
    writeFileSync(file, covering);
    expect(median()).toBe(6);
    rmSync(file);
    expect(median()).toBe(10);
  });

  test.each([["壊れている", "{"], ["形が違う", JSON.stringify({ sleeps: [["a", "b"]] })]])("%s ときは、今までどおり", (_name, text) => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      writeFileSync(file, text);
      expect(median()).toBe(10);
      expect(error).toHaveBeenCalled();
    } finally {
      error.mockRestore();
      rmSync(file);
    }
  });

  test("ファイルが無いときは、何も言わずに今までどおり", () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(median()).toBe(10);
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
});
