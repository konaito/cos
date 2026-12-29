import { describe, expect, test } from "bun:test";
import type { PersistedBody } from "../src/shared/protocol.ts";
import type { KeptRun } from "../src/server/kept.ts";
import { mergeByTime, QUIET_MS, replayBot, replaySession, TERMINAL, type ReplayOptions } from "../src/server/replay.ts";
import type { Entry } from "../src/server/transcript.ts";
import { Book, SESSION } from "./transcript-fixture.ts";

const LATER = Date.parse("2026-12-02T00:00:00.000Z");
const replay = (book: Book, options: ReplayOptions = {}, subagents: { agentId: string; toolUseId: string; entries: Entry[] }[] = []) =>
  replaySession({ sessionId: SESSION, entries: book.entries, subagents }, { now: LATER, ...options });
const short = ({ body }: { body: PersistedBody }) => {
  if (body.kind === "user" || body.kind === "text") return `${body.kind}:${body.text}`;
  if (body.kind === "run_finished") return `finished:${body.status}`;
  if (body.kind === "run_started") return `started:${body.profile}`;
  return body.kind;
};
const at = (seconds: number) => new Date(Date.parse("2026-12-01T00:00:00.000Z") + seconds * 1000).toISOString();

describe("記録から画面を作り直す", () => {
  test("1通ずつの始まりと終わりを付ける。ターミナルで続けた分は、ターミナルと分かる", () => {
    const book = new Book().user([{ type: "text", text: "1通目" }]).assistant({ type: "thinking", thinking: "" }).say("返事1");
    const terminal = new Book(at(100), "sdk-cli").user("2通目").say("返事2");
    book.entries.push(...terminal.entries);
    expect(replay(book).events.map(short)).toEqual(["user:1通目", "started:", "text:返事1", "finished:done", "user:2通目", `started:${TERMINAL}`, "text:返事2", "finished:done"]);
  });

  test("控えにある成績とアカウントを、記録の1通に戻す", () => {
    const run: KeptRun = { startedAt: at(0), endedAt: at(10), profile: "main", model: "m", agents: ["cos"], status: "done", turns: 3, durationMs: 9000 };
    const { events } = replay(new Book().user("やあ").say("どうも"), { runs: [run] });
    expect(events[1]!.body).toMatchObject({ kind: "run_started", profile: "main", agents: ["cos"] });
    expect(events.at(-1)).toMatchObject({ at: at(10), body: { status: "done", turns: 3, durationMs: 9000 } });
  });

  test("始まる前に失敗した1通は、文も控えから戻す", () => {
    const run: KeptRun = { startedAt: at(50), endedAt: at(51), ask: "届かなかった文", status: "usage_limit", durationMs: 1 };
    expect(replay(new Book().user("やあ").say("どうも"), { runs: [run] }).events.map(short)).toEqual(["user:やあ", "started:", "text:どうも", "finished:done", "user:届かなかった文", "finished:usage_limit"]);
  });

  test("待たせた印と残った文は、記録に行がある返事にも、無い返事にも戻す", () => {
    const run = (from: number, patch: Partial<KeptRun>): KeptRun => ({ startedAt: at(from), endedAt: at(from + 5), status: "usage_limit", durationMs: 1, held: true, carried: [{ text: `残り${from}` }], ...patch });
    const { events } = replay(new Book().user("やあ").say("どうも"), { runs: [run(0, { profile: "main" }), run(50, { ask: "届かなかった文" }), run(100, {})] });
    expect(events.filter(({ body }) => body.kind === "run_finished").map(({ body }) => body)).toMatchObject([0, 50, 100].map((from) => ({ held: true, carried: [{ text: `残り${from}` }] })));
    expect(events.map(short).slice(-2)).toEqual(["notices", "finished:usage_limit"]);
    expect(replay(new Book(), { runs: [run(100, { held: undefined, carried: undefined })] }).events).toEqual([]);
  });

  test("subagent の発言を、呼び出した仕事に付ける", () => {
    const book = new Book().user("数えて").call("toolu_1", "Agent", { subagent_type: "counter", description: "数える", prompt: "7文字" });
    const inner = new Book(at(2)).user("7文字").call("toolu_2", "Bash", { command: "wc" }).result("toolu_2", "7").say("7文字だった");
    const outer = new Book(at(10)).result("toolu_1", "7文字だった").say("7文字");
    book.entries.push(...outer.entries);
    const { events } = replay(book, {}, [{ agentId: "a", toolUseId: "toolu_1", entries: inner.entries.map((entry) => ({ ...entry, isSidechain: true })) }]);
    expect(events.map(short)).toEqual(["user:数えて", "started:", "job_started", "tool_call", "tool_result", "text:7文字だった", "job_finished", "text:7文字", "finished:done"]);
    expect(events[3]!.body).toMatchObject({ jobId: "toolu_1", name: "Bash" });
    expect(events[6]!.body).toMatchObject({ status: "done", reply: "7文字だった", durationMs: 9000 });
  });

  test("持ち主の文でない行と、Claude Code の埋め草は出さない", () => {
    const book = new Book()
      .user("やあ")
      .user("内側の注記", { isMeta: true })
      .user("ここまでの要約", { isCompactSummary: true })
      .user("<local-command-stdout>x</local-command-stdout>")
      .add({ type: "assistant", message: { model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text: "No response requested." }] } })
      .queued("<task-notification>x</task-notification>", { commandMode: "task-notification" })
      .say("どうも");
    expect(replay(book).events.map(short)).toEqual(["user:やあ", "started:", "text:どうも", "finished:done"]);
  });

  test("圧縮より前の分も出す", () => {
    const book = new Book().user("前").say("前の返事").add({ type: "system", subtype: "compact_boundary", parentUuid: null }).user("要約", { isCompactSummary: true }).user("後").say("後の返事");
    expect(replay(book).events.map(short).filter((line) => /^(user|text)/.test(line))).toEqual(["user:前", "text:前の返事", "user:後", "text:後の返事"]);
  });

  test("返事の途中で足した文は、返事を切らずに1回だけ出す", () => {
    const book = new Book().user("やあ").call("toolu_1", "Bash", { command: "ls" }).queued("これも").result("toolu_1", "a").say("両方やった");
    const queued = book.entries[2]!;
    book.user("これも", { uuid: (queued.attachment as { source_uuid: string }).source_uuid });
    expect(replay(book).events.map(short)).toEqual(["user:やあ", "started:", "tool_call", "user:これも", "tool_result", "text:両方やった", "finished:done"]);
  });

  test("ターミナルのコマンドは、打った形で出す", () => {
    const book = new Book().user("<command-message>x</command-message>\n<command-name>/review</command-name>\n<command-args>12</command-args>").say("見た");
    expect(short(replay(book).events[0]!)).toBe("user:/review 12");
  });

  test("足すのはターミナルで続けた分だけで、前に写した所より後に限る", () => {
    const own = new Book().user("1").say("一");
    expect(replay(own, { terminalOnly: true })).toMatchObject({ events: [], until: undefined });
    own.entries.push(...new Book(at(10), "cli").user("2").say("二").entries);
    const first = replay(own, { terminalOnly: true });
    expect(first.events.map(short)).toEqual(["user:2", `started:${TERMINAL}`, "text:二", "finished:done"]);
    expect(first.until).toBe(at(12));
    own.entries.push(...new Book(at(20)).user("3").say("三").entries);
    expect(replay(own, { terminalOnly: true, after: first.until })).toMatchObject({ events: [], until: at(12) });
    own.entries.push(...new Book(at(30), "sdk-cli").user("4").say("四").entries);
    expect(replay(own, { terminalOnly: true, after: first.until }).events.map(short)).toEqual(["user:4", `started:${TERMINAL}`, "text:四", "finished:done"]);
  });

  test("ターミナルで動いている途中の1通は待ち、長く動きが無ければ途中で終わった物として出す", () => {
    const book = new Book(undefined, "cli").user("1").say("一").user("2").call("toolu_1", "Bash", { command: "sleep" });
    const now = Date.parse(at(4));
    expect(replay(book, { terminalOnly: true, now })).toMatchObject({ held: true, until: at(2) });
    const later = replay(book, { terminalOnly: true, now: now + QUIET_MS });
    expect(later.held).toBe(false);
    expect(short(later.events.at(-1)!)).toBe("finished:aborted");
    book.result("toolu_1", "").say("二");
    expect(replay(book, { terminalOnly: true, after: later.until }).events.map(short)).toEqual([`started:${TERMINAL}`, "tool_result", "text:二", "finished:done"]);
  });

  test("bot が終わった知らせは、持ち主の文にしない。ターミナルで同じ文を打てば、打った文として出す", () => {
    const text = "【サーバーからの知らせ】立てた bot が終わった。\n\n## counter「数える」 id=b-1\n結果: 終わった\n報告:\n## x id=b-9";
    const jobs = new Set(["b-1"]);
    expect(replay(new Book().user(text).say("まとめ"), { jobs }).events[0]!.body).toEqual({ kind: "notices", jobIds: ["b-1"] });
    expect(replay(new Book(undefined, "cli").user(text).say("まとめ"), { jobs }).events[0]!.body.kind).toBe("user");
  });

  test("知らせと持ち主の文が一緒に渡った返事は、持ち主の文から始まる。一覧が変わった知らせは出さない", () => {
    const notice = "【サーバーからの知らせ】立てた bot が終わった。\n\n## counter「数える」 id=b-1\n結果: 終わった";
    const book = new Book().user("【サーバーからの知らせ】立てられる bot が変わった。").user(notice).user("続けて").say("続けた");
    const run: KeptRun = { startedAt: at(0), endedAt: at(9), profile: "main", status: "done", durationMs: 1 };
    const { events } = replay(book, { jobs: new Set(["b-1"]), runs: [run] });
    expect(events.map(({ body }) => body)).toMatchObject([{ kind: "user", text: "続けて" }, { kind: "run_started" }, { kind: "notices", jobIds: ["b-1"], during: true }, { kind: "text" }, { kind: "run_finished" }]);
  });

  test("bot の記録から、依頼、途中の指示、報告を持つ仕事に直す", () => {
    const record = { id: "b-1", bot: "counter", title: "数える", startedAt: at(0), status: "done" as const };
    const book = new Book().user("7文字").call("toolu_2", "Bash", { command: "wc" }).result("toolu_2", "7").say("7文字").user("もう一度").say("やはり7文字");
    const { events } = replayBot(record, { sessionId: SESSION, entries: book.entries, subagents: [] });
    expect(events.map(({ body }) => body.kind)).toEqual(["job_started", "tool_call", "tool_result", "text", "job_message", "text", "job_finished"]);
    expect(events[0]!.body).toMatchObject({ prompt: "7文字", detached: true });
    expect(events.at(-1)!.body).toMatchObject({ jobId: "b-1", status: "done", reply: "やはり7文字", durationMs: 6000 });
    expect(replayBot({ ...record, status: "running" }, undefined).events.map(({ body }) => body)).toMatchObject([{ kind: "job_started" }, { kind: "job_finished", status: "aborted" }]);
  });

  test("止めた1通と、利用上限で止まった1通", () => {
    const stopped = new Book().user("1").say("書きか", "tool_use").user([{ type: "text", text: "[Request interrupted by user]" }]);
    expect(short(replay(stopped).events.at(-1)!)).toBe("finished:aborted");
    const limited = new Book().user("1").assistant({ type: "text", text: "limit" }, "stop_sequence", { error: "rate_limit", isApiErrorMessage: true });
    expect(replay(limited).events.at(-1)!.body).toMatchObject({ kind: "run_finished", status: "usage_limit", detail: "limit" });
  });

  test("知らない形は数えて返す", () => {
    const book = new Book().user("1").add({ type: "brand-new" }).assistant({ type: "hologram" }).say("一");
    expect(replay(book).skipped).toEqual({ "brand-new": 1, "assistantのhologram": 1 });
  });

  test("時刻で混ぜても、それぞれの並びは変えない", () => {
    const a = [{ at: "2", n: 1 }, { at: "1", n: 2 }];
    expect(mergeByTime([a, [{ at: "2", n: 3 }]]).map(({ n }) => n)).toEqual([1, 2, 3]);
  });
});
