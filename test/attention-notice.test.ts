import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import { failedItem } from "../src/server/attention-items.ts";
import { readLog } from "../src/server/attention-log.ts";
import { loadConfig } from "../src/server/config.ts";
import { warn } from "../src/server/events.ts";
import { keptOf } from "../src/server/kept.ts";
import { rebuild } from "../src/server/records.ts";
import { replaySession } from "../src/server/replay.ts";
import type { LogEvent, Notice } from "../src/shared/protocol.ts";
import { toEntry } from "../src/web/app/AppSidebar.tsx";
import { applyEvents, EMPTY_TIMELINE } from "../src/web/model/timeline.ts";
import { Book, SESSION } from "./transcript-fixture.ts";

const homes: string[] = [];
afterAll(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })));

function world() {
  const home = mkdtempSync(join(tmpdir(), "cos-notice-"));
  homes.push(home);
  const dir = join(home, "conversations");
  const open = () => {
    const app = new App(loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), port: 4999, allowedOrigins: ["http://127.0.0.1:4999"] }));
    const items = () => app.attention.state().items.filter((item) => item.kind === "failed");
    const ack = () => items().forEach((item) => app.attention.ack(item.key, item.fingerprint));
    return { app, items, ack };
  };
  return { dir, open };
}

const later = () => Bun.sleep(5);

describe("サーバーの知らせと、対応待ちの「失敗・中断」", () => {
  test("解消を判定できない知らせは、後の返事が成功しても残り、対応済みで消える", async () => {
    const { open } = world();
    const first = open();
    const { id } = first.app.conversations.create();
    const log = first.app.conversations.log(id);
    warn(log, "読み込めなかった");
    await later();
    log.append({ kind: "run_finished", status: "done", durationMs: 1 });
    expect(first.items()).toMatchObject([{ text: "読み込めなかった" }]);
    expect(open().items()).toHaveLength(1);
    first.ack();
    expect(open().items()).toEqual([]);
  });

  test("控えに書けない知らせは、書けるまで残り、書けたら返事を待たずに消え、立て直しても戻らない", async () => {
    const { dir, open } = world();
    const first = open();
    const { id } = first.app.conversations.create();
    const log = first.app.conversations.log(id);
    const file = join(dir, `${id}.jsonl`);
    log.append({ kind: "user", text: "一" });
    chmodSync(file, 0o400);
    chmodSync(dir, 0o500);
    try {
      log.append({ kind: "run_finished", status: "done", durationMs: 1 });
      expect(first.items()).toHaveLength(1);
      await later();
      log.append({ kind: "run_finished", status: "done", durationMs: 1 });
      expect(first.items()).toHaveLength(1);
    } finally {
      chmodSync(dir, 0o700);
      chmodSync(file, 0o600);
    }
    log.append({ kind: "text", text: "次" });
    expect(first.items()).toEqual([]);
    expect(open().items()).toEqual([]);
    expect(open().app.conversations.log(id).read().some((event) => event.kind === "run_finished" && event.status === "error")).toBe(true);
  });

  test("会話の JSON を書けない知らせは、書けるまで残り、立て直した後の書き込みの成功でも消える", async () => {
    const { dir, open } = world();
    const first = open();
    const { id } = first.app.conversations.create();
    first.app.conversations.log(id).append({ kind: "user", text: "一" });
    await later();
    mkdirSync(join(dir, `${id}.json.new`));
    await first.app.conversations.open(id);
    await later();
    first.app.conversations.log(id).append({ kind: "run_finished", status: "done", durationMs: 1 });
    expect(first.items()).toHaveLength(1);
    expect(open().items()).toHaveLength(1);
    rmSync(join(dir, `${id}.json.new`), { recursive: true });
    await later();
    const second = open();
    await second.app.conversations.open(id);
    expect(second.items()).toEqual([]);
    expect(open().items()).toEqual([]);
  });

  test("知らせは、会話の一覧の「最後の返事の結果」に混ぜない", async () => {
    const { dir, open } = world();
    const first = open();
    const { id } = first.app.conversations.create();
    const log = first.app.conversations.log(id);
    log.append({ kind: "user", text: "一" });
    log.append({ kind: "run_finished", status: "done", durationMs: 1 });
    warn(log, "知らせ");
    await Bun.write(join(dir, `${id}.json`), "{");
    expect(open().app.conversations.get(id)).toMatchObject({ lastStatus: "done" });
  });
});

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const marked = (notice: Notice | undefined, seq: number, second: number): LogEvent => ({ kind: "run_finished", status: "error", detail: "知らせ", durationMs: 0, notice, seq, at: at(second) });
const succeeded = (seq: number, second: number): LogEvent => ({ kind: "run_finished", status: "done", durationMs: 1, seq, at: at(second) });
const failedIn = (events: LogEvent[], context: { unwrittenFrom?: number; savedAt?: string } = {}) => readLog(events, { isRunning: () => false, ...context }).failed.length;

describe("知らせの解消の場合分け", () => {
  test("印の無い古い知らせは、後の返事の成功で消える", () => {
    expect(failedIn([marked(undefined, 1, 1), succeeded(2, 2)])).toBe(0);
    expect(failedIn([succeeded(1, 1), marked(undefined, 2, 2)])).toBe(1);
  });

  test("控えの知らせは、書けていない始まり以後の分だけが残る", () => {
    const events = [marked({ of: "log" }, 2, 2), marked({ of: "log" }, 5, 5)];
    expect(failedIn(events)).toBe(0);
    expect(failedIn(events, { unwrittenFrom: 4 })).toBe(1);
  });

  test("会話の JSON の知らせは、知らせを足した時刻でなく、失敗の後に書けたかで決める", () => {
    const events = [marked({ of: "record", failedAt: at(2) }, 1, 9)];
    expect(failedIn(events)).toBe(1);
    expect(failedIn(events, { savedAt: at(1) })).toBe(1);
    expect(failedIn(events, { savedAt: at(2) })).toBe(1);
    expect(failedIn(events, { savedAt: at(3) })).toBe(0);
  });

  test("判定できない知らせは、控えや JSON が書けても残る", () => {
    expect(failedIn([marked({ of: "other" }, 1, 1), succeeded(2, 2)], { savedAt: at(3) })).toBe(1);
  });

  test("画面を作り直しても、知らせの印は残る", async () => {
    const notice: Notice = { of: "record", failedAt: at(1) };
    const rebuilt = await rebuild(tmpdir(), { kept: keptOf([marked(notice, 1, 2)]) });
    expect(typeof rebuilt === "object" && rebuilt.events.map(({ body }) => body)).toMatchObject([{ kind: "run_finished", notice }]);
  });
});

describe("ターミナルの返事の途中の時刻に付いた知らせ", () => {
  const book = new Book(at(0), "cli").user("質問").say("前半", "tool_use");
  book.add({ type: "assistant", message: { model: "claude-test", stop_reason: "end_turn", content: [{ type: "text", text: "後半" }] } }, 7);
  const transcript = { sessionId: SESSION, entries: book.entries, subagents: [] };
  const numbered = (events: ReturnType<typeof replaySession>["events"]) => events.map(({ at, body }, index) => ({ ...body, at, seq: index + 1 }) as LogEvent);
  const adopted = replaySession(transcript, { terminalOnly: true, now: Date.parse(at(9999)) }).events;
  const before = numbered([{ at: at(5), body: { kind: "run_finished", status: "error", detail: "知らせ", durationMs: 0, notice: { of: "other" } } }, ...adopted]);
  const rebuilt = (log: LogEvent[]) => numbered(replaySession(transcript, { runs: keptOf(log).runs, now: Date.parse(at(9999)) }).events);

  test("画面を作り直しても返事は割れず、知らせは印と時刻を保ってその後に残る", () => {
    for (const log of [rebuilt(before), rebuilt(rebuilt(before))]) {
      const runs = applyEvents(EMPTY_TIMELINE, log).items.flatMap((item) => (item.kind === "run" ? [{ status: item.status, detail: item.detail, texts: item.parts.flatMap((part) => (part.kind === "text" ? [part.text] : [])) }] : []));
      expect(runs).toEqual([
        { status: "done", detail: undefined, texts: ["前半", "後半"] },
        { status: "error", detail: "知らせ", texts: [] },
      ]);
      expect(log.filter((event) => event.kind === "run_finished" && event.notice)).toMatchObject([{ at: at(5), notice: { of: "other" } }]);
    }
  });

  test("対応済みにした知らせは、作り直しても一覧に戻らない", () => {
    const place = { conversationId: "c1", conversationTitle: "会話" };
    const item = (log: LogEvent[], acks: Record<string, string>) => failedItem(place, readLog(log, { isRunning: () => false }).failed, acks);
    const shown = item(before, {})!;
    expect(shown.text).toBe("知らせ");
    expect(item(rebuilt(before), {})?.fingerprint).toBe(shown.fingerprint);
    expect(item(rebuilt(before), { [shown.key]: shown.fingerprint })).toBeUndefined();
  });
});

describe("左の会話の一覧の失敗の印", () => {
  const conversation = { id: "c1", title: "会話", createdAt: at(1), updatedAt: at(1), lastStatus: "error" as const, running: false, replying: false };
  const failed = { key: "failed:c1", fingerprint: at(1), kind: "failed" as const, conversationId: "c1", conversationTitle: "会話", text: "止まった", since: at(1) };

  test("対応待ちが読めていれば、その判定だけで出す", () => {
    expect(toEntry(conversation, 0, [], true)).toMatchObject({ problem: undefined, attention: undefined });
    expect(toEntry(conversation, 0, [failed], true).attention).toMatchObject({ kind: "failed" });
  });

  test("対応待ちが読めていない間は、最後の返事の失敗を隠さない", () => {
    expect(toEntry(conversation, 0, [], false).problem).toBeDefined();
  });
});
