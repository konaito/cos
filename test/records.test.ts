import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnRequest, TurnResult } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { EventLogs } from "../src/server/events.ts";
import type { LogEvent } from "../src/shared/protocol.ts";
import { Book, jsonl, SESSION, shelf, type Shelf } from "./transcript-fixture.ts";

let place: Shelf;
let home: string;
let resumed: (string | undefined)[];
const before = process.env.CLAUDE_CONFIG_DIR;
beforeEach(() => {
  place = shelf();
  home = realpathSync(mkdtempSync(join(tmpdir(), "cos-records-")));
  resumed = [];
  process.env.CLAUDE_CONFIG_DIR = place.config;
});
afterEach(() => {
  if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = before;
  for (const dir of [place.config, home]) rmSync(dir, { recursive: true, force: true });
});

const now = (offset = 0) => new Date(Date.now() + offset).toISOString();

// Claude Code の代わりに、読んだ文と返事を記録に書く。
async function turn(_config: Config, request: TurnRequest): Promise<TurnResult> {
  resumed.push(request.resume);
  request.onSession?.({ sessionId: SESSION, model: "claude-test", agents: ["cos"] });
  const asked = request.letters.map(({ text }) => text).join("\n");
  const reply = `${asked}への返事`;
  const book = new Book(now(-1000));
  book.add({ type: "user", message: { role: "user", content: asked } }, 1).add({ type: "assistant", message: { model: "claude-test", stop_reason: "end_turn", content: [{ type: "text", text: reply }] } }, 0.001);
  appendFileSync(place.file, jsonl(book.entries));
  await Bun.sleep(5);
  request.onEvent({ kind: "text", text: reply });
  return { sessionId: SESSION, status: "done", text: reply, durationMs: 5, rounds: 1, turns: 1, made: [], unread: [] };
}

function serve() {
  const config: Config = { ...loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), agentsRoot: join(import.meta.dir, "..") }), camHome: undefined, tracker: undefined, bashGuard: undefined };
  // 記録の置き場の名前は、作業場所から決まる。
  const folder = join(place.config, "projects", config.space.replaceAll(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(folder, { recursive: true });
  place.file = join(folder, `${SESSION}.jsonl`);
  return new ConversationManager(config, new EventLogs(), { turn });
}

const terminal = (text: string, reply: string) => appendFileSync(place.file, jsonl(new Book(now(), "sdk-cli").add({ type: "user", message: { role: "user", content: text } }, 0.001).add({ type: "assistant", message: { model: "claude-test", stop_reason: "end_turn", content: [{ type: "text", text: reply }] } }, 0.001).entries));
const said = (events: LogEvent[]) => events.flatMap((event) => (event.kind === "user" || event.kind === "text" ? [event.text] : event.kind === "run_finished" ? [event.status] : []));
const seqs = (events: LogEvent[]) => events.map(({ seq }) => seq);

async function talked(...texts: string[]) {
  const manager = serve();
  const { id } = manager.create();
  for (const text of texts) {
    expect(await manager.receive(id, text)).toMatchObject({ accepted: true });
    await manager.settled(id);
  }
  return { manager, id, file: join(home, "conversations", `${id}.jsonl`) };
}

test("ターミナルで続けた分が、開くと1回だけ足され、自分の分は二重にならない", async () => {
  const { manager, id } = await talked("一");
  await manager.catchUp(id);
  expect(said(manager.log(id).read())).toEqual(["一", "一への返事", "done"]);
  terminal("ターミナルから", "ターミナルへの返事");
  await Promise.all([manager.catchUp(id), manager.catchUp(id)]);
  await manager.catchUp(id);
  const expected = ["一", "一への返事", "done", "ターミナルから", "ターミナルへの返事", "done"];
  expect(said(manager.log(id).read())).toEqual(expected);
  await Bun.sleep(5);
  await manager.receive(id, "二");
  await manager.settled(id);
  await manager.catchUp(id);
  expect(said(manager.log(id).read())).toEqual([...expected, "二", "二への返事", "done"]);
  expect(resumed).toEqual([undefined, SESSION]);
});

test("サーバーを立て直しても resume で続き、ターミナルの分を二重に足さない", async () => {
  const { id } = await talked("一");
  terminal("ターミナルから", "ターミナルへの返事");
  const first = serve();
  await first.recover();
  await first.catchUp(id);
  const second = serve();
  await second.recover();
  await second.catchUp(id);
  expect(said(second.log(id).read())).toEqual(["一", "一への返事", "done", "ターミナルから", "ターミナルへの返事", "done"]);
  await second.receive(id, "二");
  await second.settled(id);
  expect(resumed.at(-1)).toBe(SESSION);
});

test("控えを消しても、成績とアカウントまで同じ画面に戻る", async () => {
  const { manager, id, file } = await talked("一", "二");
  terminal("ターミナルから", "ターミナルへの返事");
  await manager.catchUp(id);
  const old = manager.log(id).read();
  rmSync(file);
  const again = serve();
  await again.recover();
  const rebuilt = again.log(id).read();
  const shape = (events: LogEvent[]): object[] => events.flatMap(({ seq: _seq, at: _at, ...body }): object[] => (body.kind === "user_queued" ? [] : body.kind === "user" ? [{ kind: body.kind, text: body.text }] : [body]));
  expect(JSON.parse(JSON.stringify(shape(rebuilt)))).toEqual(JSON.parse(JSON.stringify(shape(old))));
  await again.catchUp(id);
  expect(again.log(id).read()).toHaveLength(rebuilt.length);
  expect(new EventLogs().open(file).read()).toEqual(rebuilt);
});

test("動いている間に控えを消しても、欠けた控えを残さない", async () => {
  const { manager, id, file } = await talked("一");
  rmSync(file);
  await manager.receive(id, "二");
  await manager.settled(id);
  const saved = new EventLogs().open(file);
  expect(saved.damaged).toBe(false);
  expect(saved.read()).toEqual(manager.log(id).read());
});

test("途中が欠けた控えは作り直し、元のファイルは名前を変えて残す", async () => {
  const { id, file } = await talked("一", "二");
  const lines = readFileSync(file, "utf8").split("\n");
  writeFileSync(file, `${lines.slice(3).join("\n")}{"kind":"te`);
  const again = serve();
  await again.recover();
  expect(said(again.log(id).read())).toEqual(["一", "一への返事", "done", "二", "二への返事", "done"]);
  expect(seqs(again.log(id).read())).toEqual(again.log(id).read().map((_, index) => index + 1));
  expect(readdirSync(join(home, "conversations")).filter((name) => name.includes(".damaged-"))).toHaveLength(1);
});

test("渡していない文は、控えを消しても待ちに戻り、送られる", async () => {
  const { manager, id, file } = await talked("一");
  const path = join(home, "conversations", `${id}.json`);
  const record = JSON.parse(readFileSync(path, "utf8")) as { kept: { waiting: unknown[] } };
  expect(record.kept.waiting).toEqual([]);
  record.kept.waiting.push({ messageId: "m-9", text: "待っていた文", at: now() });
  writeFileSync(path, JSON.stringify(record));
  rmSync(file);
  void manager;
  const again = serve();
  await again.recover();
  await again.settled(id);
  expect(said(again.log(id).read())).toEqual(["一", "一への返事", "done", "待っていた文", "待っていた文への返事", "done"]);
});

test("記録が無ければ始めず、理由を返す。これまでの控えは残る", async () => {
  const { manager, id } = await talked("一");
  rmSync(place.file);
  const sent = await manager.receive(id, "二");
  expect(sent).toMatchObject({ accepted: false });
  expect(JSON.stringify(sent)).toContain(SESSION);
  expect((await manager.sessions(id))!.entrance).toEqual({ state: "missing", sessionId: SESSION });
  expect(resumed).toHaveLength(1);
  expect(said(manager.log(id).read())).toEqual(["一", "一への返事", "done"]);
});

test("待ちの文から始めるときも、記録が無ければ Claude Code を呼ばない", async () => {
  const { manager, id } = await talked("一");
  rmSync(place.file);
  manager.send(id, "二");
  await manager.settled(id);
  expect(resumed).toHaveLength(1);
  expect(manager.log(id).read().findLast((event) => event.kind === "run_finished")).toMatchObject({ status: "error" });
});

test("読めない間に控えが無ければ空のまま待ち、読めるようになると作り直す", async () => {
  const { id, file } = await talked("一");
  rmSync(file);
  chmodSync(place.file, 0);
  const again = serve();
  await again.recover();
  expect(again.log(id).read()).toEqual([]);
  expect(await again.receive(id, "二")).toMatchObject({ accepted: false });
  expect(existsSync(file)).toBe(false);
  chmodSync(place.file, 0o600);
  await again.catchUp(id);
  expect(said(again.log(id).read())).toEqual(["一", "一への返事", "done"]);
  expect(await again.receive(id, "二")).toMatchObject({ accepted: true });
  await again.settled(id);
});

test("続けるコマンドは、記録のある会話にだけ付く", async () => {
  const { manager, id } = await talked("一");
  expect((await manager.sessions(id))!.entrance).toMatchObject({ state: "present", sessionId: SESSION });
  expect((await manager.sessions(manager.create().id))!.entrance).toEqual({ state: "none" });
  expect(await manager.sessions("../../x")).toBeUndefined();
});
