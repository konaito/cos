import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Attention, type AttentionSource } from "../src/server/attention.ts";
import type { AttentionItem } from "../src/shared/attention.ts";
import type { LogEvent, PersistedBody } from "../src/shared/protocol.ts";
import { EventLogs } from "../src/server/events.ts";
import { replayBotTerminal, replaySession } from "../src/server/replay.ts";
import { Book, SESSION } from "./transcript-fixture.ts";
import { endOnScreen, hasRead, type Screen } from "../src/web/chat/useMarkRead.ts";
import { applyEvents, EMPTY_TIMELINE } from "../src/web/model/timeline.ts";

type Page = { visible?: boolean; bottom?: number; covered?: (x: number) => boolean; loaded?: boolean };

// 表示域は 0 から 600、入力欄の帯は 500 から下。最後の発言の下端を bottom に置く。
function screen({ visible = true, bottom = 440, covered = () => false, loaded = true }: Page = {}): Screen {
  const inside = {};
  const part = (top: number, end: number) => ({ getBoundingClientRect: () => ({ top, bottom: end, left: 0, right: 700 }), contains: (other: unknown) => other === inside });
  return {
    visibilityState: visible ? "visible" : "hidden",
    querySelector: (selector) => {
      if (!selector.startsWith('[data-conversation-id="c1"]')) return null;
      if (selector.includes("viewport-footer")) return part(500, 600);
      if (selector.includes("message-group")) return loaded ? part(bottom - 900, bottom) : null;
      return part(0, 600);
    },
    elementFromPoint: (x) => (covered(x) ? {} : inside),
  };
}

describe("末尾が画面に出ているか", () => {
  test("見えていれば読んだとする", () => {
    expect(endOnScreen(screen(), "c1")).toBe(true);
  });

  test.each([
    ["裏のタブ", { visible: false }],
    ["読み込み中", { loaded: false }],
    ["上にさかのぼっていて、末尾が入力欄の下にある", { bottom: 900 }],
    ["末尾が表示域より上にある", { bottom: -10 }],
    ["シートが全体に重なる", { covered: () => true }],
    ["右の端にアクティビティが重なる", { covered: (x: number) => x > 300 }],
  ] as [string, Page][])("%s間は読んでいない", (_, page) => {
    expect(endOnScreen(screen(page), "c1")).toBe(false);
  });

  test("開いているのが別の会話なら読んでいない", () => {
    expect(endOnScreen(screen(), "c2")).toBe(false);
  });
});

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

describe("既読", () => {
  let clock = 0;
  const events = (...bodies: PersistedBody[]): LogEvent[] =>
    bodies.map((body) => ({ ...body, seq: ++clock, at: new Date(Date.UTC(2026, 0, 1, 0, 0, clock)).toISOString() }) as LogEvent);
  const replied: PersistedBody = { kind: "run_finished", status: "done", durationMs: 1 };

  test("古い中身を見ても、新しい完了は消えない。既読は立て直しても残り、次の完了でまた出る", () => {
    const home = mkdtempSync(join(tmpdir(), "cos-read-"));
    dirs.push(home);
    const log = events(replied);
    const source: AttentionSource = {
      conversations: () => [{ id: "c1", title: "会話1", running: false, replying: false }],
      events: () => ({ events: log, damaged: false }),
      isRunning: () => false,
      waiting: () => 0,
    };
    const start = () => new Attention(home, source, { roots: [] });
    const unreadOf = (attention: Attention): AttentionItem | undefined => attention.state().items.find((item) => item.kind === "review");
    const shownAt = () => applyEvents(EMPTY_TIMELINE, log).finishedAt;
    const read = (attention: Attention, at: readonly string[]) => {
      const unread = unreadOf(attention)!;
      if (hasRead(screen(), unread, at)) attention.ack(unread.key, unread.fingerprint);
    };

    const attention = start();
    const first = shownAt();
    expect(hasRead(screen(), unreadOf(attention)!, [])).toBe(false);
    read(attention, first);
    expect(unreadOf(start())).toBeUndefined();

    log.push(...events(replied));
    const again = start();
    expect(unreadOf(again)).toBeDefined();
    read(again, first);
    expect(unreadOf(again)).toBeDefined();
    read(again, shownAt());
    expect(unreadOf(start())).toBeUndefined();
  });
});

describe("ターミナルで続けた分が、古い時刻のまま後から足される", () => {
  const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();

  function conversation() {
    const home = mkdtempSync(join(tmpdir(), "cos-read-"));
    dirs.push(home);
    const log = new EventLogs().open(join(home, "c1.jsonl"));
    const attention = new Attention(home, { conversations: () => [{ id: "c1", title: "会話1", running: false, replying: false }], events: () => ({ events: log.read(), damaged: false }), isRunning: () => false, waiting: () => 0 }, { roots: [] });
    const unread = () => attention.state().items.find((item) => item.kind === "review")!;
    return { log, unread };
  }

  test("後から届いた古い出来事があっても、受け取った完了は読める", () => {
    const { log, unread } = conversation();
    log.append({ kind: "job_started", jobId: "j1", botId: "researcher", description: "調べる", prompt: "調べて" }, at(1));
    log.append({ kind: "run_finished", status: "done", durationMs: 1 }, at(20));
    const terminal = new Book(at(10), "cli").user("ターミナルから").say("ターミナルへの返事");
    for (const { at, body } of replayBotTerminal("j1", { sessionId: SESSION, entries: terminal.entries, subagents: [] }).events) log.append(body, at);
    expect(log.read().at(-1)!.at < unread().fingerprint).toBe(true);
    expect(hasRead(screen(), unread(), applyEvents(EMPTY_TIMELINE, log.read()).finishedAt)).toBe(true);
  });

  test("まだ受け取っていない完了は、それより新しい出来事を受け取っていても消さない", () => {
    const { log, unread } = conversation();
    log.append({ kind: "run_finished", status: "done", durationMs: 1 }, at(20));
    const received = log.read().slice();
    const terminal = new Book(at(10), "cli").user("ターミナルから").say("ターミナルへの返事");
    for (const { at, body } of replaySession({ sessionId: SESSION, entries: terminal.entries, subagents: [] }, { terminalOnly: true, now: Date.UTC(2026, 0, 2) }).events) log.append(body, at);
    expect(unread().fingerprint < at(20)).toBe(true);
    expect(hasRead(screen(), unread(), applyEvents(EMPTY_TIMELINE, received).finishedAt)).toBe(false);
  });
});
