import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Attention, type AttentionSource } from "../src/server/attention.ts";
import type { AttentionItem } from "../src/shared/attention.ts";
import type { LogEvent, PersistedBody } from "../src/shared/protocol.ts";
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
    const shownAt = () => applyEvents(EMPTY_TIMELINE, log).lastAt;
    const read = (attention: Attention, at: string) => {
      const unread = unreadOf(attention)!;
      if (hasRead(screen(), unread, at)) attention.ack(unread.key, unread.fingerprint);
    };

    const attention = start();
    const first = shownAt();
    expect(hasRead(screen(), unreadOf(attention)!, "")).toBe(false);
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
