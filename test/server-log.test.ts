import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, warn } from "../src/server/events.ts";

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cos-log-"));
  path = join(dir, "c.jsonl");
});
afterEach(() => {
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

// ディスクがいっぱいのときと同じく、足すのも書き直すのも失敗させる。
const block = () => {
  chmodSync(path, 0o400);
  chmodSync(dir, 0o500);
};
const unblock = () => {
  chmodSync(dir, 0o700);
  chmodSync(path, 0o600);
};
const kinds = (log: EventLog) => log.read().map((event) => event.kind);

describe("会話の控えの破損と書き込み失敗", () => {
  test("書きかけの最後の行の後に足しても、足した分は読める", () => {
    const first = new EventLog(path);
    first.append({ kind: "text", text: "一" });
    writeFileSync(path, `${readFileSync(path, "utf8")}{"kind":"te`);
    const torn = new EventLog(path);
    expect(torn.damaged).toBe(true);
    torn.append({ kind: "text", text: "二" });
    expect(new EventLog(path).read().map((event) => (event.kind === "text" ? event.text : ""))).toEqual(["一", "二"]);
  });

  test("出来事の形でない行は捨てる", () => {
    writeFileSync(path, `null\n5\n{"kind":"text","text":"一","seq":1,"at":"2026-12-28T00:00:00.000Z"}\n`);
    const log = new EventLog(path);
    expect(log.damaged).toBe(true);
    expect(kinds(log)).toEqual(["text"]);
  });

  test("書けなくても投げず、返事が終わってから知らせ、書けるようになると全部書き直す", () => {
    const log = new EventLog(path);
    log.append({ kind: "user", text: "一" });
    block();
    expect(() => log.append({ kind: "text", text: "返事" })).not.toThrow();
    expect(kinds(log)).toEqual(["user", "text"]);
    log.append({ kind: "run_finished", status: "done", durationMs: 1 });
    const notice = log.read().at(-1)!;
    expect(notice).toMatchObject({ kind: "run_finished", status: "error" });
    expect(JSON.stringify(notice)).toContain("ディスクに書けませんでした");
    unblock();
    log.append({ kind: "text", text: "次" });
    const saved = new EventLog(path);
    expect(saved.damaged).toBe(false);
    expect(saved.read()).toEqual(log.read());
  });

  test("読めない行がある控えを書き直すときは、元を残す", () => {
    const broken = `{"kind":"text","text":"一","seq":1,"at":"2026-12-28T00:00:00.000Z"}\n壊れた行\n`;
    writeFileSync(path, broken);
    const log = new EventLog(path);
    block();
    log.append({ kind: "text", text: "二" });
    unblock();
    log.append({ kind: "text", text: "三" });
    const kept = readdirSync(dir).filter((name) => name.startsWith("c.jsonl.damaged-"));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(dir, kept[0]!), "utf8")).toBe(broken);
    expect(new EventLog(path).read()).toEqual(log.read());
  });

  test("知らせは、返事の途中には割り込まない", () => {
    const log = new EventLog(path);
    log.append({ kind: "user", text: "一" });
    warn(log, "知らせ");
    expect(kinds(log)).toEqual(["user"]);
    log.append({ kind: "run_finished", status: "done", durationMs: 1 });
    expect(log.read().at(-1)).toMatchObject({ status: "error", detail: "知らせ" });
    warn(log, "返事の外");
    expect(log.read().at(-1)).toMatchObject({ detail: "返事の外" });
  });

  test("画面1つへの送信が投げても、ほかの画面と書き込みは続く", () => {
    const log = new EventLog(path);
    const heard: string[] = [];
    log.subscribe(() => {
      throw new Error("閉じた流れ");
    });
    log.subscribe((event) => heard.push(event.kind));
    log.append({ kind: "text", text: "一" });
    log.append({ kind: "text", text: "二" });
    expect(heard).toEqual(["text", "text"]);
    expect(new EventLog(path).read()).toHaveLength(2);
  });
});
