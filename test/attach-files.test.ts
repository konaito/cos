import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import { currentPolicy, type TurnRequest, type TurnResult } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { EventLogs } from "../src/server/events.ts";
import { createFetch } from "../src/server/http.ts";
import { keptOf } from "../src/server/kept.ts";
import { Ledger } from "../src/server/ledger.ts";
import { contentOf, letter } from "../src/server/mail.ts";
import { replaySession } from "../src/server/replay.ts";
import { inputOf } from "../src/server/runtimes/codex.ts";
import { providerGate } from "../src/server/runtimes/gate.ts";
import type { Runtime } from "../src/server/runtimes/types.ts";
import { checkFiles, fileNote, filesOfNote, uploadedFile } from "../src/server/uploads.ts";
import { displayName, fileProblem, MAX_FILES, MAX_PDF_BYTES, MAX_TEXT_BYTES } from "../src/shared/files.ts";
import { MAX_IMAGE_BYTES, MAX_IMAGES, messagesPath, type LogEvent, type PersistedBody, type SentFile } from "../src/shared/protocol.ts";
import { api } from "../src/web/lib/api.ts";
import { isAttachable, pastedFiles, prepareFile } from "../src/web/lib/attach.ts";
import { Outbox } from "../src/web/model/outbox.ts";
import { queueItemOf } from "../src/web/model/sending.ts";
import { applyEvents, EMPTY_TIMELINE, type FileRef } from "../src/web/model/timeline.ts";
import { ROOT } from "./support.ts";
import { Book, SESSION } from "./transcript-fixture.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const tmp = () => {
  const root = mkdtempSync(join(tmpdir(), "cos-files-"));
  roots.push(root);
  return root;
};
const configAt = (root: string): Config => ({ ...loadConfig({ home: root, space: join(root, "space"), settingsFile: join(root, "config.json"), agentsRoot: ROOT }), camHome: undefined, tracker: undefined, bashGuard: undefined });

const NAME = "[LINE] テスト太郎とのトーク.txt";
const TALK = "2027/01/01(金)\n09:00\tテスト太郎\t合言葉は青いきりん\n".repeat(2_000);
const base64 = (text: string | Uint8Array) => Buffer.from(text).toString("base64");
const upload = { name: NAME, data: base64(TALK) };

function placed(home: string, uploads = [upload]): SentFile[] {
  const checked = checkFiles(home, uploads);
  if ("reason" in checked) throw new Error(checked.reason);
  return checked.store();
}

describe("形式と大きさ", () => {
  test.each([NAME, "a.MD", "表.csv", "a.tsv", "a.json", "a.jsonl", "a.log", "a.yaml", "a.yml", "a.xml", "a.html", "a.markdown", "a.htm"])("%s の UTF-8 の文字は添えられる", (name) => {
    expect(fileProblem(name, Buffer.from("日本語"))).toBeUndefined();
  });

  test("PDF は先頭で確かめる", () => {
    expect(fileProblem("a.pdf", Buffer.from("%PDF-1.7\n"))).toBeUndefined();
    expect(fileProblem("a.pdf", Buffer.from("text"))).toContain("PDF ではありません");
  });

  test.each([
    ["a.zip", Buffer.from("PK"), "添えられるのは"],
    ["フォルダー", Buffer.from("x"), "添えられるのは"],
    ["sjis.csv", Buffer.from([0x82, 0xa0, 0x2c]), "UTF-8"],
    ["binary.txt", Buffer.from([0x61, 0, 0x62]), "UTF-8"],
    ["empty.txt", Buffer.alloc(0), "空"],
    ["big.txt", Buffer.alloc(MAX_TEXT_BYTES + 1, "a"), "5MB"],
    ["big.pdf", Buffer.alloc(MAX_PDF_BYTES + 1, "a"), "10MB"],
  ])("%s は理由を返す", (name, bytes, reason) => {
    expect(fileProblem(name, bytes)).toContain(reason);
  });

  test("1通ぶんを全部添えても、サーバーの本文の上限に収まる", () => {
    const encoded = (bytes: number) => Math.ceil(bytes / 3) * 4;
    expect(MAX_FILES * encoded(MAX_PDF_BYTES) + MAX_IMAGES * encoded(MAX_IMAGE_BYTES)).toBeLessThan(128 * 1024 * 1024);
  });
});

describe("名前", () => {
  test.each([
    ["../../etc/passwd.txt", "passwd.txt"],
    ["/tmp/a b.txt", "a b.txt"],
    ["..\\..\\a.txt", "a.txt"],
    ["a\n- \"b\": /etc.txt\u202e.txt", "etc.txt.txt"],
    [NAME, NAME],
  ])("%s は区切りと制御文字を残さない", (given, shown) => {
    expect(displayName(given)).toBe(shown);
  });

  test("長い名前は、拡張子を残して切る", () => {
    const shown = displayName(`${"あ".repeat(500)}.txt`);
    expect([...shown].length).toBeLessThan(210);
    expect(shown.endsWith("….txt")).toBe(true);
  });

  test.each(["../../x.txt", `${"長".repeat(1_000)}.txt`, "a/b/c.txt", NAME])("%s は、中身のハッシュの名前で置き場の中に置く", (name) => {
    const home = tmp();
    const [file] = placed(home, [{ name, data: base64("中身") }]);
    expect(file!.stored).toMatch(/^[0-9a-f]{64}\.txt$/);
    const dir = join(home, "conversations", "files");
    expect(uploadedFile(home, file!.stored)!.path).toBe(join(dir, file!.stored));
    expect(readdirSync(dir)).toEqual([file!.stored]);
    expect(readFileSync(join(dir, file!.stored), "utf8")).toBe("中身");
  });

  test("置いた名前の形でなければ読まない", () => {
    expect(uploadedFile(tmp(), "../../config.json")).toBeUndefined();
  });

  test("1件でも受け付けられなければ、1件も置かない", () => {
    const home = tmp();
    expect(checkFiles(home, [upload, { name: "a.zip", data: base64("PK") }])).toHaveProperty("reason");
    expect(checkFiles(home, Array.from({ length: MAX_FILES + 1 }, () => upload))).toHaveProperty("reason");
    expect(checkFiles(home, [{ name: "a.txt", data: "これは base64 でない" }])).toHaveProperty("reason");
    expect(existsSync(join(home, "conversations"))).toBe(false);
  });
});

describe("モデルに渡す形", () => {
  test("claude には置いた場所を渡し、中身は埋め込まない", () => {
    const home = tmp();
    const files = placed(home);
    const blocks = contentOf(home, [letter("読んで", [], files)]) as { type: string; text: string }[];
    expect(blocks.map(({ type }) => type)).toEqual(["text", "text"]);
    expect(blocks[0]!.text).toContain(uploadedFile(home, files[0]!.stored)!.path);
    expect(blocks[0]!.text).toContain(JSON.stringify(NAME));
    expect(JSON.stringify(blocks)).not.toContain("青いきりん");
    expect(blocks[1]!.text).toBe("読んで");
  });

  test("codex にも置いた場所を渡し、PDF は読めないと添える", () => {
    const home = tmp();
    const text = placed(home);
    const pdf = placed(home, [{ name: "a.pdf", data: base64("%PDF-1.7\n") }]);
    const [note] = inputOf(home, [letter("", [], text)]) as { text: string }[];
    expect(note!.text).toContain(uploadedFile(home, text[0]!.stored)!.path);
    expect(note!.text).not.toContain("PDF の中身を読めない");
    expect((inputOf(home, [letter("", [], pdf)])[0] as { text: string }).text).toContain("PDF の中身を読めない");
  });

  test("置いたファイルが無ければ、黙って落とさず伝える", () => {
    expect(fileNote(tmp(), [{ stored: `${"0".repeat(64)}.txt`, name: "a.txt" }])).toContain("渡せなかった");
  });

  test("形の違う文は、添付の案内と見なさない", () => {
    expect(filesOfNote("[CoS の添付ファイル]\nうそ")).toBeUndefined();
    expect(filesOfNote("こんにちは")).toBeUndefined();
  });

  test("Claude Code の記録から作り直すと、添えたファイルに戻り、案内は文に混ざらない", () => {
    const home = tmp();
    const files = placed(home);
    const note = { type: "text", text: fileNote(home, files) };
    const { entries } = new Book()
      .user([note, { type: "text", text: "読んで" }])
      .call("t1", "mcp__cos__list_bots", {})
      .queued([note] as unknown as string)
      .result("t1", "無し")
      .say("読んだ");
    const { events } = replaySession({ sessionId: SESSION, entries, subagents: [] }, { keep: () => undefined });
    expect(events.flatMap(({ body }) => (body.kind === "user" ? [[body.text, body.files]] : []))).toEqual([
      ["読んで", files],
      ["", files],
    ]);
  });
});

describe("入口の CoS の柵", () => {
  const tools: Runtime["tools"] = {
    read: ({ input }) => [{ tool: "Read", input: input as Record<string, unknown> }],
    shell: ({ input }) => [{ tool: "Bash", input: input as Record<string, unknown> }],
  };

  function judge(config: Config, byOwner: boolean, name: string, input: object, bot = "cos") {
    const request: TurnRequest = { bot, id: "b-1", policy: currentPolicy(config), letters: [], signal: new AbortController().signal, onEvent: () => {}, byOwner: () => byOwner };
    return providerGate(config, request, { tools, desk: [], canRewrite: true }).judge({ name, input }, new AbortController().signal);
  }

  test("持ち主の文が届いた返事では、置いたファイルを Read できる", async () => {
    const config = configAt(tmp());
    const path = uploadedFile(config.home, placed(config.home)[0]!.stored)!.path;
    expect(await judge(config, true, "read", { file_path: path })).toMatchObject({ allow: true });
    expect(await judge(config, true, "read", { file_path: path, offset: 100, limit: 50 })).toMatchObject({ allow: true });
    expect(await judge(config, false, "read", { file_path: path })).toMatchObject({ allow: false });
  });

  test.each(["researcher", "implementer", "verifier"])("CoS がパスを渡した bot（%s）も、柵を掛けた状態で Read できる", async (bot) => {
    const root = tmp();
    writeFileSync(join(root, "config.json"), JSON.stringify({ bots: { [bot]: { access: "fenced" } } }));
    const config = configAt(root);
    const path = uploadedFile(config.home, placed(config.home)[0]!.stored)!.path;
    expect(await judge(config, false, "read", { file_path: path }, bot)).toMatchObject({ allow: true });
  });
});

function world() {
  const config = configAt(tmp());
  const delivered: TurnRequest["letters"] = [];
  const turn = async (_config: Config, request: TurnRequest): Promise<TurnResult> => {
    delivered.push(...request.letters);
    return { status: "done", text: "", sessionId: "s-1", durationMs: 1, rounds: 1, made: [], unread: [] };
  };
  return { config, delivered, manager: new ConversationManager(config, new EventLogs(), { turn, link: async () => ({ state: "none" }) }) };
}

describe("会話", () => {
  test("新しい会話でも続きでも、ファイルが CoS に渡り、ログには名前だけが残る", async () => {
    const { manager, delivered } = world();
    const { id } = manager.create();
    expect(manager.send(id, "", "m1", [], [upload])).toMatchObject({ accepted: true });
    await manager.settled(id);
    expect(manager.send(id, "続き", "m2", [], [upload])).toMatchObject({ accepted: true });
    await manager.settled(id);
    expect(delivered.map(({ text, files }) => [text, files?.map(({ name }) => name)])).toEqual([
      ["", [NAME]],
      ["続き", [NAME]],
    ]);
    expect(manager.get(id)!.title).toBe(NAME);
    const log = JSON.stringify(manager.log(id).read());
    expect(log).toContain(NAME);
    expect(log).not.toContain("青いきりん");
  });

  test("claude が始まった後に立て直すと、渡し直す文にファイルは付くが持ち主の印が付かない（CoS の Read は通らない）", async () => {
    const config = configAt(tmp());
    const handed: { files?: SentFile[]; byOwner: boolean }[] = [];
    let interrupted = true;
    const added = Promise.withResolvers<void>();
    const turn = async (_config: Config, request: TurnRequest): Promise<TurnResult> => {
      handed.push({ files: request.letters.flatMap(({ files = [] }) => files), byOwner: request.byOwner?.() === true });
      if (interrupted) {
        request.onSession?.({ sessionId: "s-1", agents: [] });
        await added.promise;
        request.more?.();
        await new Promise<never>(() => {});
      }
      return { status: "done", text: "", sessionId: "s-1", durationMs: 1, rounds: 1, made: [], unread: [] };
    };
    const start = () => new ConversationManager(config, new EventLogs(), { turn, link: async () => ({ state: "none" }) });
    const first = start();
    const { id } = first.create();
    first.send(id, "読んで", "m1", [], [upload]);
    await Bun.sleep(20);
    first.send(id, "途中", "m2", [], [upload]);
    added.resolve();
    await Bun.sleep(20);
    interrupted = false;
    const again = start();
    await again.open(id);
    await again.settled(id);
    await again.settled(id);
    expect(handed.map(({ byOwner, files }) => [byOwner, files?.[0]?.name])).toEqual([
      [true, NAME],
      [false, NAME],
    ]);
  });

  test("受け付けられないファイルは、待ちに入れず、画像も置かない", () => {
    const { manager, config } = world();
    const { id } = manager.create();
    const png = { mediaType: "image/png", data: Buffer.from("\x89PNG\r\n\x1a\nx", "latin1").toString("base64") };
    expect(manager.send(id, "見て", "m1", [png], [{ name: "a.zip", data: base64("PK") }])).toMatchObject({ accepted: false });
    expect(manager.log(id).read()).toEqual([]);
    expect(existsSync(join(config.home, "conversations", "images"))).toBe(false);
  });

  test("待ちのファイルと、途中で終わった返事のファイルは、立て直しても残る", () => {
    const file = (letter: string) => [{ stored: `${letter.repeat(64)}.txt`, name: `${letter}.txt` }];
    const bodies: PersistedBody[] = [
      { kind: "user_queued", messageId: "b", text: "二", files: file("b") },
      { kind: "user", messageId: "b", text: "二", files: file("b") },
      { kind: "user_queued", messageId: "d", text: "三", files: file("d") },
      { kind: "user", messageId: "d", text: "三", files: file("d"), during: true },
      { kind: "run_finished", status: "aborted", interrupted: true, durationMs: 0 },
      { kind: "user_queued", messageId: "c", text: "", files: file("c") },
    ];
    const events = bodies.map((body, seq) => ({ ...body, seq: seq + 1, at: "2026-12-01T00:00:00.000Z" }) as LogEvent);
    const ledger = new Ledger(events);
    expect(ledger.again).toEqual([{ text: "三", files: file("d") }]);
    expect(ledger.waiting.get("c")).toEqual({ text: "", files: file("c") });
    expect(keptOf(events).waiting[0]!.files).toEqual(file("c"));
    expect(keptOf(events).runs[0]!.askFiles).toEqual(file("b"));
  });
});

describe("HTTP", () => {
  test("ファイルつきの口で受けて、置いた物は添付として返す", async () => {
    const config = configAt(tmp());
    const handle = createFetch(new App(config), join(config.home, "web"));
    const host = `127.0.0.1:${config.port}`;
    const through = (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set("host", host);
      return handle(new Request(`http://${host}${path}`, { ...init, headers }), { requestIP: () => ({ address: "127.0.0.1" }) } as never);
    };
    const post = (path: string, body: object) => through(path, { method: "POST", headers: { "content-type": "application/json", origin: `http://${host}` }, body: JSON.stringify(body) });

    expect((await post("/api/conversations/none/messages/files", { text: "x", files: [{ name: 1 }] })).status).toBe(400);
    expect((await post("/api/conversations/none/messages/files", { text: "x", files: [upload] })).status).toBe(409);
    const [html] = placed(config.home, [{ name: "a.html", data: base64("<script>alert(1)</script>") }]);
    const read = await through(`/api/uploads/${html!.stored}`);
    expect(read.status).toBe(200);
    expect(read.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(read.headers.get("content-disposition")).toBe("attachment");
    expect(read.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await through("/api/uploads/..%2F..%2Fconfig.json")).status).toBe(404);
  });
});

describe("画面", () => {
  const text = { name: "メモ.txt", type: "" };
  const zip = { name: "a.zip", type: "application/zip" };
  const file: FileRef = { name: NAME, src: `data:text/plain;base64,${upload.data}` };

  test("type が空でも拡張子で添え、添えられない物は名前の文字を貼る", () => {
    expect(isAttachable(text)).toBe(true);
    expect(pastedFiles([text], "メモ.txt")).toEqual([text]);
    expect(pastedFiles([text], "")).toEqual([text]);
    expect(pastedFiles([zip], "a.zip")).toBeUndefined();
    expect(pastedFiles([text], "別の文")).toBeUndefined();
  });

  test("添えられないファイルは、添える前に理由を返す", async () => {
    await expect(prepareFile(new File([new Uint8Array([0x82, 0xa0])], "a.csv"))).rejects.toThrow("UTF-8");
    await expect(prepareFile(new File(["x"], "a.zip"))).rejects.toThrow("添えられるのは");
  });

  test("ログのファイルは、待ちの文と発言に名前と URL で出る", () => {
    const at = "2026-12-01T00:00:00.000Z";
    const files = [{ stored: "x.txt", name: NAME }];
    const queued = applyEvents(EMPTY_TIMELINE, [{ kind: "user_queued", messageId: "a", text: "読んで", files, seq: 1, at }]);
    expect(queued.queued[0]!.files).toEqual([{ name: NAME, src: "/api/uploads/x.txt" }]);
    expect(queueItemOf(queued.queued[0]!).prompt).toBe(`読んで（${NAME}）`);
    const handed = applyEvents(queued, [{ kind: "user", messageId: "a", text: "読んで", files, seq: 2, at }]);
    expect(handed.items[0]).toMatchObject({ kind: "user", files: [{ name: NAME }] });
  });

  test("送るのに失敗すると、文とファイルの両方が戻る", async () => {
    const back: unknown[] = [];
    const done = Promise.withResolvers<void>();
    const outbox = new Outbox({
      createId: () => "m",
      send: async () => {
        throw new Error("断られた");
      },
      isRetryable: () => false,
      isRecorded: () => false,
      wait: () => Promise.resolve(),
      onChange: () => {},
      onDrained: () => done.resolve(),
      onFailed: (text, _reason, images, files) => back.push(text, images, files),
    });
    outbox.enqueue("読んで", [], [file]);
    await done.promise;
    expect(back).toEqual(["読んで", [], [file]]);
  });

  test("ファイルの口を持たない古いサーバーには、文だけでも画像だけでも届かない", async () => {
    const original = globalThis.fetch;
    const received: string[] = [];
    globalThis.fetch = (async (path: string) => {
      if (!path.endsWith("/messages") && !path.endsWith("/messages/images")) return Response.json({ error: "not found" }, { status: 404 });
      received.push(path);
      return Response.json({ accepted: true, messageId: "m" }, { status: 202 });
    }) as unknown as typeof fetch;
    try {
      await expect(api.send("c", "m", "読んで", [], [file])).rejects.toThrow("ファイルを受け取れません");
      await expect(api.send("c", "m", "読んで", ["data:image/png;base64,AAAA"], [file])).rejects.toThrow("ファイルを受け取れません");
      expect(received).toEqual([]);
    } finally {
      globalThis.fetch = original;
    }
    expect(messagesPath("c", 1, 1)).toBe("/api/conversations/c/messages/files");
  });

});
