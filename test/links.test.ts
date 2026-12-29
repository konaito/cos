import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, rmSync } from "node:fs";
import { blockedBy, linkOf } from "../src/server/links.ts";
import { Book, SESSION, shelf, type Shelf } from "./transcript-fixture.ts";

let place: Shelf;
const before = process.env.CLAUDE_CONFIG_DIR;
beforeEach(() => {
  place = shelf();
  process.env.CLAUDE_CONFIG_DIR = place.config;
});
afterEach(() => {
  if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = before;
  rmSync(place.config, { recursive: true, force: true });
});

const write = () => place.write(new Book().user("やあ").say("どうも").entries);

test("まだ動いていない会話は止めない", async () => {
  const link = await linkOf(place.space, undefined);
  expect(link).toEqual({ state: "none" });
  expect(blockedBy(link)).toBeUndefined();
});

test("記録があれば、ターミナルで続けるコマンドを返す", async () => {
  write();
  const link = await linkOf(place.space, SESSION);
  expect(link).toEqual({ state: "present", sessionId: SESSION, command: `cd '${place.space}' && claude --resume ${SESSION}` });
  expect(blockedBy(link)).toBeUndefined();
});

test("見出しを作れない記録でも、あれば「ある」にする", async () => {
  place.write(new Book().say("返事だけ").entries);
  expect((await linkOf(place.space, SESSION)).state).toBe("present");
});

test("無ければ止め、sessionId を伝える", async () => {
  const link = await linkOf(place.space, SESSION);
  expect(link).toEqual({ state: "missing", sessionId: SESSION });
  expect(blockedBy(link)).toContain(SESSION);
});

test("別の作業場所の記録には、続けるコマンドを出さない", async () => {
  write();
  expect((await linkOf("/work/cos-test/other", SESSION)).state).toBe("missing");
});

test("読めない間は止め、読めるようになれば戻る", async () => {
  write();
  chmodSync(place.file, 0);
  expect(blockedBy(await linkOf(place.space, SESSION))).toContain("読み込めない");
  chmodSync(place.file, 0o600);
  expect((await linkOf(place.space, SESSION)).state).toBe("present");
});
