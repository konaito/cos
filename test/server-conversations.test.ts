import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnRequest, TurnResult } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { EventLogs } from "../src/server/events.ts";
import type { LogEvent } from "../src/shared/protocol.ts";
import { SESSION, shelf, type Shelf } from "./transcript-fixture.ts";

let place: Shelf;
let home: string;
let during: () => void;
const before = process.env.CLAUDE_CONFIG_DIR;
beforeEach(() => {
  place = shelf();
  home = realpathSync(mkdtempSync(join(tmpdir(), "cos-broken-")));
  during = () => {};
  process.env.CLAUDE_CONFIG_DIR = place.config;
});
afterEach(() => {
  if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = before;
  chmodSync(dir(), 0o700);
  for (const path of [place.config, home]) rmSync(path, { recursive: true, force: true });
});

const dir = () => join(home, "conversations");

async function turn(_config: Config, request: TurnRequest): Promise<TurnResult> {
  request.onSession?.({ sessionId: SESSION, model: "claude-test", agents: ["cos"] });
  during();
  request.onEvent({ kind: "text", text: "返事" });
  return { sessionId: SESSION, status: "done", text: "返事", durationMs: 1, rounds: 1, turns: 1, made: [], unread: [] };
}

function serve() {
  const config: Config = { ...loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), agentsRoot: join(import.meta.dir, "..") }), camHome: undefined, tracker: undefined, bashGuard: undefined };
  const folder = join(place.config, "projects", config.space.replaceAll(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(folder, { recursive: true });
  place.file = join(folder, `${SESSION}.jsonl`);
  // 記録は置くだけで、中身は使わない。
  writeFileSync(place.file, `${JSON.stringify({ type: "user", uuid: "u-1", sessionId: SESSION, timestamp: "2026-12-28T00:00:00.000Z", cwd: config.space, message: { role: "user", content: "一" } })}\n`, { flag: "a" });
  return new ConversationManager(config, new EventLogs(), { turn, link: async () => ({ state: "none" }) });
}

async function talked() {
  const manager = serve();
  const { id } = manager.create();
  await manager.receive(id, "一");
  await manager.settled(id);
  return { manager, id };
}

// content に null が混じる行は、画面の形に直すところで投げる。
const poison = () => appendFileSync(place.file, `${JSON.stringify({ type: "user", uuid: "u-bad", sessionId: SESSION, entrypoint: "sdk-cli", timestamp: new Date().toISOString(), message: { role: "user", content: [null] } })}\n`);
const notices = (events: LogEvent[]) => events.flatMap((event) => (event.kind === "run_finished" && event.status === "error" ? [event.detail ?? ""] : []));

test("会話の JSON が1つ壊れても、一覧と再開は止まらず、控えから作り直して知らせる", async () => {
  const { id } = await talked();
  const other = serve().create().id;
  writeFileSync(join(dir(), `${id}.json`), '{"id":"');
  const again = serve();
  expect(() => again.list()).not.toThrow();
  expect(again.list().map((conversation) => conversation.id).sort()).toEqual([id, other].sort());
  expect(again.get(id)).toMatchObject({ title: "一", lastStatus: "done" });
  expect((await again.sessions(id))!.entrance).toEqual({ state: "none" });
  await again.recover();
  expect(notices(again.log(id).read()).join()).toContain("壊れていたので");
  expect(readdirSync(dir()).filter((name) => name.startsWith(`${id}.json.damaged-`))).toHaveLength(1);
  expect(again.jobs()).toEqual([]);
});

test("形の違う JSON と、開けない会話があっても、ほかの会話は出る", async () => {
  const { id } = await talked();
  writeFileSync(join(dir(), "c-null.json"), "null");
  mkdirSync(join(dir(), "c-closed.json"));
  const list = serve().list();
  expect(list.map((conversation) => conversation.id).sort()).toEqual([id, "c-closed", "c-null"].sort());
  expect(list.find((conversation) => conversation.id === "c-closed")!.title).toStartWith("読み込めない会話");
});

test("ディスクに書けない間の文は受けずに理由を返し、待ちにも入れない", async () => {
  const { manager, id } = await talked();
  const length = manager.log(id).read().length;
  chmodSync(dir(), 0o500);
  const sent = manager.send(id, "二");
  expect(sent).toMatchObject({ accepted: false });
  expect(JSON.stringify(sent)).toContain("ディスクに書けない");
  expect(manager.log(id).read()).toHaveLength(length);
});

test("返事の途中で書けなくなっても、返事は終わり、持ち主に知らせる", async () => {
  const { manager, id } = await talked();
  during = () => chmodSync(dir(), 0o500);
  expect(manager.send(id, "二")).toMatchObject({ accepted: true });
  await manager.settled(id);
  const events = manager.log(id).read();
  expect(events.filter((event) => event.kind === "run_finished" && event.status === "done")).toHaveLength(2);
  expect(notices(events).join()).toContain("会話の保存データをディスクに書けませんでした");
  expect(manager.get(id)).toMatchObject({ lastStatus: "done", running: false });
});

test("ターミナルの分を読めなくても、持ち主の文は受けて、知らせる", async () => {
  const { manager, id } = await talked();
  poison();
  expect(await manager.receive(id, "二")).toMatchObject({ accepted: true });
  await manager.settled(id);
  expect(notices(manager.log(id).read()).join()).toContain("ターミナルで続けた分を読み込めませんでした");
});

test("記録から画面を作り直せなくても、会話は開けて、直れば作り直す", async () => {
  const { id } = await talked();
  const good = await Bun.file(place.file).text();
  poison();
  rmSync(join(dir(), `${id}.jsonl`));
  const again = serve();
  expect(await again.open(id)).toBe(false);
  writeFileSync(place.file, good);
  expect(await again.open(id)).toBe(true);
  expect(again.log(id).read().length).toBeGreaterThan(0);
});

test("セッションが始まる前に落ちて控えが書きかけでも、持ち主の文は残り、止まった返事として閉じる", async () => {
  const { id } = serve().create();
  writeFileSync(join(dir(), `${id}.json`), "{");
  writeFileSync(join(dir(), `${id}.jsonl`), `${JSON.stringify({ kind: "user", text: "壊れる前の文", seq: 1, at: "2026-12-28T00:00:00.000Z" })}\n{"kind":"te`);
  const again = serve();
  await again.recover();
  expect(again.get(id)!.title).toBe("壊れる前の文");
  expect(again.log(id).read().map((event) => (event.kind === "run_finished" ? event.status : event.kind))).toEqual(["user", "aborted", "error"]);
});

test("壊れた JSON の作り直しを書けなくても、立て直した後に会話が残る", async () => {
  const { id } = await talked();
  writeFileSync(join(dir(), `${id}.json`), '{"id":"');
  const fresh = join(dir(), `${id}.json.new`);
  mkdirSync(fresh);
  const stuck = serve();
  await stuck.recover();
  expect(stuck.get(id)).toMatchObject({ title: "一" });
  rmSync(fresh, { recursive: true });
  const again = serve();
  expect(again.list().map((conversation) => conversation.id)).toEqual([id]);
  expect(again.get(id)).toMatchObject({ title: "一" });
  const damaged = readdirSync(dir()).filter((name) => name.startsWith(`${id}.json.damaged-`));
  expect(damaged.length).toBeGreaterThan(0);
  for (const name of damaged) expect(readFileSync(join(dir(), name), "utf8")).toBe('{"id":"');
});

test("会話の JSON を書けるようになった後、また書けなくなったら、もう一度知らせる", async () => {
  const { manager, id } = await talked();
  const failures = () => notices(manager.log(id).read()).filter((detail) => detail.includes("会話の保存データをディスクに書けませんでした")).length;
  const fail = async (text: string) => {
    during = () => chmodSync(dir(), 0o500);
    expect(manager.send(id, text)).toMatchObject({ accepted: true });
    await manager.settled(id);
    chmodSync(dir(), 0o700);
  };
  await fail("二");
  expect(failures()).toBe(1);
  during = () => {};
  expect(manager.send(id, "三")).toMatchObject({ accepted: true });
  await manager.settled(id);
  await fail("四");
  expect(failures()).toBe(2);
});

test("同じ ID で送り直した文は1通のままで、書けない間でも受け付け済みと返す", async () => {
  const { manager, id } = await talked();
  expect(manager.send(id, "二", "m-2")).toMatchObject({ accepted: true });
  await manager.settled(id);
  const length = manager.log(id).read().length;
  expect(manager.send(id, "二", "m-2")).toEqual({ accepted: true, messageId: "m-2" });
  chmodSync(dir(), 0o500);
  expect(manager.send(id, "二", "m-2")).toEqual({ accepted: true, messageId: "m-2" });
  expect(await manager.receive(id, "二", "m-2")).toEqual({ accepted: true, messageId: "m-2" });
  await manager.settled(id);
  expect(manager.log(id).read()).toHaveLength(length);
  expect(manager.log(id).read().filter((event) => event.kind === "user_queued" && event.messageId === "m-2")).toHaveLength(1);
});

test("動いている間に設定が壊れたら、返事はエラーで終わって理由が出る", async () => {
  const { manager, id } = await talked();
  writeFileSync(join(home, "config.json"), "{");
  expect(manager.send(id, "二")).toMatchObject({ accepted: true });
  await manager.settled(id);
  expect(notices(manager.log(id).read()).join()).toContain("config.json");
});
