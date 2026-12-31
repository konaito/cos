import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLogs } from "../src/server/events.ts";
import { createFetch } from "../src/server/http.ts";
import { App } from "../src/server/app.ts";
import { Attention, type AttentionSource } from "../src/server/attention.ts";
import { loadConfig } from "../src/server/config.ts";
import type { LogEvent, PersistedBody } from "../src/shared/protocol.ts";

// 画面は対応待ちを数秒ごとに読む。何も変わらない読み直しで主スレッドを塞がないことを、秒数でなく処理の回数で確かめる。

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "cos-cost-"));
  dirs.push(dir);
  return dir;
};

let clock = 0;
const events = (...bodies: PersistedBody[]): LogEvent[] =>
  bodies.map((body) => ({ ...body, seq: ++clock, at: new Date(Date.UTC(2026, 0, 1, 0, 0, clock)).toISOString() }) as LogEvent);
const add = (id: string, path: string): PersistedBody[] => [
  { kind: "tool_call", id, name: "Bash", input: { command: `git -C /nowhere/demo worktree add -b ${id} ${path} origin/main` } },
  { kind: "tool_result", id, output: "ok", isError: false },
];

function counting<T>(run: () => T): { result: T; realpath: number; exists: number } {
  const realpath = spyOn(fs, "realpathSync");
  const exists = spyOn(fs, "existsSync");
  try {
    const result = run();
    return { result, realpath: realpath.mock.calls.length, exists: exists.mock.calls.length };
  } finally {
    realpath.mockRestore();
    exists.mockRestore();
  }
}

describe("対応待ちの読み直し", () => {
  test("何も変わらなければ、worktree の場所を解き直さない", async () => {
    const root = temp();
    const paths = Array.from({ length: 20 }, (_, n) => join(root, "demo.wt", `gone-${n}`));
    let log = events(...paths.flatMap((path, n) => add(`w${n}`, path)));
    let revision = 1;
    const source: AttentionSource = {
      conversations: () => [{ id: "c1", title: "会話1", running: false, replying: false }],
      events: () => ({ events: log, revision, damaged: false }),
      isRunning: () => false,
      waiting: () => 0,
    };
    const attention = new Attention(temp(), source, { roots: [root], command: async () => ({ code: 1, stdout: "", stderr: "no" }) });
    attention.state();
    await attention.settled();
    const first = attention.state();

    const again = counting(() => attention.state());
    expect(again.realpath).toBe(0);
    expect(again.exists).toBeLessThan(paths.length);
    expect(again.result).toEqual(first);

    // 新しく作った分は、次の読み直しで出る。
    const made = join(root, "demo.wt", "made");
    mkdirSync(made, { recursive: true });
    log = [...log, ...events(...add("made", made))];
    revision++;
    expect(attention.state().items.map((item) => item.key).filter((key) => key.endsWith("/made"))).toHaveLength(1);
  });

  test("裏の確かめがまとめて終わっても、控えのファイルは1件ごとに書かない", async () => {
    const root = temp();
    const paths = Array.from({ length: 20 }, (_, n) => join(root, "demo.wt", `gone-${n}`));
    const log = events(...paths.flatMap((path, n) => add(`w${n}`, path)));
    const source: AttentionSource = {
      conversations: () => [{ id: "c1", title: "会話1", running: false, replying: false }],
      events: () => ({ events: log, damaged: false }),
      isRunning: () => false,
      waiting: () => 0,
    };
    const home = temp();
    const attention = new Attention(home, source, { roots: [root], command: async () => ({ code: 1, stdout: "", stderr: "no" }) });
    const write = spyOn(fs, "writeFileSync");
    try {
      attention.state();
      await attention.settled();
      expect(write.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      write.mockRestore();
    }
    const saved = JSON.parse(fs.readFileSync(join(home, "attention.json"), "utf8"));
    expect(Object.keys(saved.worktrees)).toHaveLength(paths.length);
  });

  test("控えを書けない間も、変化の無い読み直しは投げない", async () => {
    const root = temp();
    const home = temp();
    let log = events(...add("w0", join(root, "demo.wt", "gone")));
    const source: AttentionSource = {
      conversations: () => [{ id: "c1", title: "会話1", running: false, replying: false }],
      events: () => ({ events: log, damaged: false }),
      isRunning: () => false,
      waiting: () => 0,
    };
    const options = { roots: [root], command: async () => ({ code: 1, stdout: "", stderr: "no" }) };
    const first = new Attention(home, source, options);
    first.state();
    await first.settled();
    const restarted = new Attention(home, source, options);
    const write = spyOn(fs, "writeFileSync").mockImplementation(() => {
      throw new Error("ENOSPC");
    });
    const report = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() => restarted.state()).not.toThrow();
      log = [...log, ...events(...add("w1", join(root, "demo.wt", "another")))];
      expect(() => restarted.state()).toThrow("ENOSPC");
      expect(() => restarted.state()).not.toThrow();
      await restarted.settled();
    } finally {
      write.mockRestore();
      report.mockRestore();
    }
  });

  test("控えが変わらなければ、出来事を写し直さない", () => {
    const home = temp();
    mkdirSync(join(home, "conversations"), { recursive: true });
    const id = "c-cost";
    const at = new Date(Date.UTC(2026, 0, 1)).toISOString();
    writeFileSync(join(home, "conversations", `${id}.jsonl`), `${JSON.stringify({ kind: "user", text: "頼む", seq: 1, at })}\n`);
    writeFileSync(join(home, "conversations", `${id}.json`), JSON.stringify({ id, title: "会話", createdAt: at, updatedAt: at }));
    const app = new App(loadConfig({ home, space: join(home, "space") }));
    app.attention.state();
    const read = spyOn(app.conversations.log(id), "read");
    app.attention.state();
    expect(read).toHaveBeenCalledTimes(0);
    app.conversations.log(id).append({ kind: "run_finished", status: "error", detail: "落ちた", durationMs: 1 });
    expect(app.attention.state().items.map((item) => item.kind)).toContain("failed");
    expect(read).toHaveBeenCalledTimes(1);
  });

  test.each(["/api/attention", "/api/bots", "recover"])("立て直した直後の %s は、控えを1会話ずつ読み、間にほかの要求を通す", async (what) => {
    const home = temp();
    mkdirSync(join(home, "conversations"), { recursive: true });
    const at = new Date(Date.UTC(2026, 0, 1)).toISOString();
    const count = 5;
    for (let n = 0; n < count; n++) {
      const id = `c-warm-${n}`;
      writeFileSync(join(home, "conversations", `${id}.jsonl`), `${JSON.stringify({ kind: "user", text: "頼む", seq: 1, at })}\n${JSON.stringify({ kind: "run_finished", status: "done", durationMs: 1, seq: 2, at })}\n`);
      writeFileSync(join(home, "conversations", `${id}.json`), JSON.stringify({ id, title: "会話", createdAt: at, updatedAt: at, kept: { runs: [] } }));
    }
    const app = new App(loadConfig({ home, space: join(home, "space") }));
    let turn = 0;
    let running = true;
    const tick = () => setTimeout(() => (turn++, running && tick()), 0);
    const turns = new Map<string, number>();
    const open = EventLogs.prototype.open;
    const spy = spyOn(EventLogs.prototype, "open").mockImplementation(function (this: EventLogs, path: string) {
      if (!turns.has(path)) turns.set(path, turn);
      return open.call(this, path);
    });
    tick();
    try {
      if (what === "recover") await app.conversations.recover();
      else {
        const host = `127.0.0.1:${app.config.port}`;
        const response = await createFetch(app, home)(new Request(`http://${host}${what}`, { headers: { host } }));
        expect(response.status).toBe(200);
      }
    } finally {
      running = false;
      spy.mockRestore();
    }
    expect(turns.size).toBe(count);
    expect(new Set(turns.values()).size).toBe(count);
  });
});
