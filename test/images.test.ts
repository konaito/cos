import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import type { TurnRequest, TurnResult } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { EventLogs } from "../src/server/events.ts";
import { createFetch } from "../src/server/http.ts";
import { imageFile, keepUploads } from "../src/server/images.ts";
import { keptOf } from "../src/server/kept.ts";
import { Ledger } from "../src/server/ledger.ts";
import { contentOf, letter } from "../src/server/mail.ts";
import { replaySession } from "../src/server/replay.ts";
import { relay } from "../src/site/lib/relay.ts";
import { MAX_IMAGE_BYTES, messagesPath, type LogEvent, type PersistedBody } from "../src/shared/protocol.ts";
import { Book, SESSION } from "./transcript-fixture.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const tmp = () => {
  const root = mkdtempSync(join(tmpdir(), "cos-images-"));
  roots.push(root);
  return root;
};
const configAt = (root: string): Config => ({ ...loadConfig({ home: root, space: join(root, "space"), settingsFile: join(root, "config.json"), agentsRoot: join(import.meta.dir, "..") }), camHome: undefined, tracker: undefined, bashGuard: undefined });

const PNG = Buffer.from("\x89PNG\r\n\x1a\nsample", "latin1").toString("base64");
const upload = { mediaType: "image/png", data: PNG };
const image = { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } } as const;

describe("画像を置く", () => {
  test("同じ中身は同じ名前になり、控えの下に置く", () => {
    const home = tmp();
    const first = keepUploads(home, [upload, upload]);
    if (!("names" in first)) throw new Error(first.reason);
    expect(first.names[0]).toBe(first.names[1]!);
    expect(imageFile(home, first.names[0]!)!.path).toStartWith(join(home, "conversations", "images"));
  });

  test.each([
    ["6枚", Array.from({ length: 6 }, () => upload)],
    ["知らない形式", [upload, { mediaType: "image/svg+xml", data: PNG }]],
    ["大きすぎる", [upload, { mediaType: "image/png", data: Buffer.alloc(MAX_IMAGE_BYTES + 1).toString("base64") }]],
    ["中身が形式と違う", [upload, { mediaType: "image/jpeg", data: PNG }]],
  ])("%s は理由を返し、1枚も置かない", (_name, uploads) => {
    const home = tmp();
    expect(keepUploads(home, uploads)).toHaveProperty("reason");
    expect(existsSync(join(home, "conversations"))).toBe(false);
  });

  test("名前の形が違う物は読まない", () => {
    expect(imageFile(tmp(), "../../config.json")).toBeUndefined();
  });
});

describe("モデルに渡す形", () => {
  test("画像は文の前に置き、画像だけの1通に空の文を足さない", () => {
    const home = tmp();
    const { names } = keepUploads(home, [upload]) as { names: string[] };
    expect(contentOf(home, [letter("見て", names), letter("", names)])).toEqual([image, { type: "text", text: "見て" }, image]);
  });

  test("置いた画像が無ければ、黙って落とさず文で伝える", () => {
    expect(contentOf(tmp(), [letter("", [`${"0".repeat(64)}.png`])])).toEqual([{ type: "text", text: expect.stringContaining("渡せなかった") }]);
  });
});

describe("会話", () => {
  function world(gate?: Promise<void>) {
    const config = configAt(tmp());
    const delivered: [string, number | undefined][] = [];
    const turn = async (_config: Config, request: TurnRequest): Promise<TurnResult> => {
      delivered.push(...request.letters.map(({ text, images }): [string, number | undefined] => [text, images?.length]));
      await gate;
      delivered.push(...(request.more?.() ?? []).map(({ text, images }): [string, number | undefined] => [text, images?.length]));
      return { status: "done", text: "", sessionId: "s-1", durationMs: 1, rounds: 1, made: [], unread: [] };
    };
    const manager = new ConversationManager(config, new EventLogs(), { turn, link: async () => ({ state: "none" }) });
    return { manager, delivered };
  }

  test("返事の途中で送った画像も渡り、ログに名前が残る", async () => {
    const gate = Promise.withResolvers<void>();
    const { manager, delivered } = world(gate.promise);
    const { id } = manager.create();
    expect(manager.send(id, "", "m1", [upload])).toMatchObject({ accepted: true });
    await Bun.sleep(5);
    manager.send(id, "途中", "m2", [upload]);
    gate.resolve();
    await manager.settled(id);
    expect(delivered).toEqual([["", 1], ["途中", 1]]);
    expect(manager.log(id).read().flatMap((event) => (event.kind === "user" ? [event.images?.length] : []))).toEqual([1, 1]);
    expect(manager.get(id)!.title).toBe("画像");
  });

  test("受け付けられない画像は、待ちに入れずに理由を返す", () => {
    const { manager } = world();
    const { id } = manager.create();
    expect(manager.send(id, "見て", "m1", [{ mediaType: "text/plain", data: PNG }])).toMatchObject({ accepted: false });
    expect(manager.log(id).read()).toEqual([]);
  });

  test("待ちの画像と、途中で終わった返事の画像は、立て直しても残る", () => {
    const bodies: PersistedBody[] = [
      { kind: "user_queued", messageId: "a", text: "一", images: ["a.png"] },
      { kind: "user", messageId: "a", text: "一", images: ["a.png"] },
      { kind: "user_queued", messageId: "b", text: "二", images: ["b.png"] },
      { kind: "user", messageId: "b", text: "二", images: ["b.png"], during: true },
      { kind: "run_finished", status: "aborted", interrupted: true, durationMs: 0 },
      { kind: "user_queued", messageId: "c", text: "", images: ["c.png"] },
    ];
    const events = bodies.map((body, seq) => ({ ...body, seq: seq + 1, at: "2026-12-01T00:00:00.000Z" }) as LogEvent);
    const ledger = new Ledger(events);
    expect(ledger.again).toEqual([{ text: "二", images: ["b.png"] }]);
    expect(ledger.waiting.get("c")).toEqual({ text: "", images: ["c.png"] });
    expect(keptOf(events).waiting[0]!.images).toEqual(["c.png"]);
  });
});

describe("Claude Code の記録から作り直す", () => {
  test("画像だけの文も、途中で足した画像も、画面の控えに戻る", () => {
    const { entries } = new Book()
      .user([image])
      .call("t1", "mcp__cos__list_bots", {})
      .queued([image, { type: "text", text: "途中" }] as unknown as string)
      .result("t1", "無し")
      .say("見た");
    const { events } = replaySession({ sessionId: SESSION, entries, subagents: [] }, { keep: () => "x.png" });
    expect(events.flatMap(({ body }) => (body.kind === "user" ? [[body.text, body.images]] : []))).toEqual([["", ["x.png"]], ["途中", ["x.png"]]]);
  });

  test("置けない画像は [image] と残す", () => {
    const { entries } = new Book().user([image]).say("見た");
    const { events } = replaySession({ sessionId: SESSION, entries, subagents: [] }, { keep: () => undefined });
    expect(events.find(({ body }) => body.kind === "user")!.body).toEqual({ kind: "user", text: "[image]" });
  });
});

describe("HTTP", () => {
  test("サイトの中継を通して、画像を読める。形の違う送信は断る", async () => {
    const config = configAt(tmp());
    const handle = createFetch(new App(config), join(config.home, "web"));
    const host = `127.0.0.1:${config.port}`;
    const send = (async (target: URL, sent: RequestInit) => {
      const headers = new Headers(sent.headers);
      headers.set("host", host);
      return handle(new Request(`http://${host}${target.pathname}`, { ...sent, headers }));
    }) as unknown as typeof fetch;
    const through = (path: string, init: RequestInit = {}) => relay(new Request(`https://cos.example.com${path}`, init), { apiOrigin: "https://cos-api.example.com", clientId: "a", clientSecret: "b" }, send);

    const { names } = keepUploads(config.home, [upload]) as { names: string[] };
    const read = await through(`/api/images/${names[0]}`);
    expect(read.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await read.arrayBuffer()).toString("base64")).toBe(PNG);

    const bad = await through("/api/conversations/none/messages", { method: "POST", headers: { "content-type": "application/json", origin: config.allowedOrigins[0]! }, body: JSON.stringify({ text: "", images: [1] }) });
    expect(bad.status).toBe(400);
    expect((await through("/api/images/x.png")).status).toBe(404);

    const split = { method: "POST", headers: { "content-type": "application/json", origin: config.allowedOrigins[0]! }, body: JSON.stringify({ text: "", images: [1] }) };
    expect((await through(messagesPath("none", 1), split)).status).toBe(400);
  });
});
