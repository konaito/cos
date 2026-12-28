import { existsSync, statSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import type { AckRequest } from "../shared/attention.ts";
import { REPLAY_ENDED, REPLAY_STARTED, SERVER_HEADER, type CancelMessageResponse, type ModelChoice, type SendMessageRequest, type SendMessageResponse, type StopRequest, type StopResponse, type StreamEvent } from "../shared/protocol.ts";
import type { App } from "./app.ts";
import { briefEvent, toolDetail } from "./brief.ts";
import type { EventLog } from "./events.ts";
import { imageFile } from "./images.ts";
import { workImage } from "./workimage.ts";
import { workRoot } from "./workplace.ts";

const HEARTBEAT_MS = 15_000;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export function hostAllowed(host: string | null, port: number, publicHosts: string[] = []): boolean {
  if (host === null) return false;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}` || publicHosts.includes(host);
}

export function originAllowed(origin: string | null, method: string, allowed: string[]): boolean {
  if (origin === null) return method === "GET" || method === "HEAD";
  return allowed.includes(origin);
}

// 立て直しや続きの取り込みに失敗しても、いまある控えは見せる。次に開いたときにもう一度試す。
async function opened(app: App, id: string): Promise<void> {
  await app.conversations.open(id).catch((error) => console.error(`会話 ${id} を開けなかった: ${String(error)}`));
}

// SSE の id は「番号:時刻」。控えが作り直されたり欠けたりすると、同じ番号が別の出来事を指すので、時刻でも確かめる。
function resumeFrom(log: EventLog, cursor: string): number {
  const colon = cursor.indexOf(":");
  const seq = Number(colon < 0 ? cursor : cursor.slice(0, colon));
  if (!Number.isInteger(seq) || seq <= 0) return 0;
  const [found] = log.read(seq - 1);
  if (found?.seq === seq) return colon < 0 || found.at === cursor.slice(colon + 1) ? seq : 0;
  return seq === log.read().at(-1)?.seq ? seq : 0;
}

function sse(app: App, conversationId: string, cursor: string, signal: AbortSignal, brief: boolean): Response {
  const log = app.conversations.log(conversationId);
  const after = resumeFrom(log, cursor);
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (text: string) => controller.enqueue(encoder.encode(text));
      const send = (event: StreamEvent) => {
        const id = event.seq === null ? "" : `id: ${event.seq}:${event.at}\n`;
        write(`${id}data: ${JSON.stringify(brief ? briefEvent(event) : event)}\n\n`);
      };
      // Bun は最初のチャンクまで応答のヘッダを送らないので、記録が空の会話でもすぐ1行書く
      write(": open\n\n");
      // 過去の分が何回に分かれて届いても、画面が途中を出さずに待てるよう、始まりと終わりを知らせる。
      if (brief) write(`event: ${REPLAY_STARTED}\ndata: {}\n\n`);
      // 始めから流すときは、画面が前に持っていた分を捨てさせる。
      if (after === 0) write("event: reset\ndata: {}\n\n");
      let lastSeq = after;
      const unsubscribe = log.subscribe((event) => {
        if (event.seq !== null) {
          if (event.seq <= lastSeq) return;
          lastSeq = event.seq;
        }
        send(event);
      });
      for (const event of log.read(after)) {
        if (event.seq <= lastSeq) continue;
        lastSeq = event.seq;
        send(event);
      }
      if (brief) write(`event: ${REPLAY_ENDED}\ndata: {}\n\n`);
      // 閉じた流れに書くと投げる。タイマーの中で投げると、サーバーごと落ちる。
      const heartbeat = setInterval(() => {
        try {
          write(": keep-alive\n\n");
        } catch {
          cleanup();
        }
      }, HEARTBEAT_MS);
      cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
      };
      signal.addEventListener("abort", () => {
        cleanup();
        try {
          controller.close();
        } catch {
          // 既に閉じている
        }
      });
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
}

function staticFile(webRoot: string, pathname: string): Response | undefined {
  const relative = normalize(decodeURIComponent(pathname)).replace(/^(\.\.(\/|\\|$))+/, "");
  const candidate = join(webRoot, relative);
  if (candidate !== webRoot && !candidate.startsWith(webRoot + sep)) return undefined;
  if (existsSync(candidate) && statSync(candidate).isFile()) return new Response(Bun.file(candidate));
  const index = join(webRoot, "index.html");
  if (!pathname.startsWith("/api/") && existsSync(index)) return new Response(Bun.file(index));
  return undefined;
}

function createHandler(app: App, webRoot: string) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const { port, allowedOrigins, publicHosts } = app.config;
    if (!hostAllowed(request.headers.get("host"), port, publicHosts)) return json({ error: "この Host では受け付けない" }, 403);
    if (!originAllowed(request.headers.get("origin"), request.method, allowedOrigins)) {
      return json({ error: "この Origin からは受け付けない" }, 403);
    }

    const path = url.pathname.split("/").filter((part) => part !== "");
    if (path[0] !== "api") {
      if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "not found" }, 404);
      return staticFile(webRoot, url.pathname) ?? json({ error: "画面がまだビルドされていない（bun run build）" }, 404);
    }

    const [, resource, id, action, target, targetAction] = path;
    if (request.method === "GET") {
      if (resource === "state" && !id) return json(app.state());
      if (resource === "bots" && !id) return json(app.bots());
      if (resource === "attention" && !id) return json(app.attention.state());
      if (resource === "models" && !id) {
        try {
          return json(await app.models.settings());
        } catch (error) {
          console.error(`モデルの一覧を取れなかった: ${String(error)}`);
          return json({ error: "モデルの一覧を取れなかった" }, 503);
        }
      }
      if (resource === "bots" && id && !action) {
        const bot = app.bot(decodeURIComponent(id));
        return bot ? json(bot) : json({ error: "bot が無い" }, 404);
      }
      if (resource === "images" && id && !action) {
        const image = imageFile(app.config.home, id);
        if (!image) return json({ error: "画像が無い" }, 404);
        return new Response(Bun.file(image.path), { headers: { "content-type": image.type, "x-content-type-options": "nosniff", "cache-control": "private, max-age=31536000, immutable" } });
      }
      if (resource === "files" && !id) {
        const image = workImage(workRoot(app.config.space), url.searchParams.get("path") ?? "");
        if (!image) return json({ error: "画像が無い" }, 404);
        return new Response(new Uint8Array(image.bytes), {
          headers: {
            "content-type": image.type,
            "x-content-type-options": "nosniff",
            // SVG を直接開いても、中のスクリプトを動かさず、外へ取りに行かせない。
            "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
            "cross-origin-resource-policy": "same-origin",
            "cache-control": "no-store",
          },
        });
      }
      if (resource === "conversations" && !id) return json(app.conversations.list());
      if (resource === "conversations" && id && !action) {
        const conversation = app.conversations.get(id);
        return conversation ? json(conversation) : json({ error: "会話が無い" }, 404);
      }
      if (resource === "conversations" && id && action === "log") {
        if (!app.conversations.get(id)) return json({ error: "会話が無い" }, 404);
        const after = Number(url.searchParams.get("after") ?? 0);
        await opened(app, id);
        return json(app.conversations.log(id).read(Number.isFinite(after) ? after : 0));
      }
      if (resource === "conversations" && id && action === "events") {
        if (!app.conversations.get(id)) return json({ error: "会話が無い" }, 404);
        const cursor = request.headers.get("last-event-id") ?? url.searchParams.get("after") ?? "0";
        await opened(app, id);
        // 控えを先に流す。端末で続けた分は、読み終わりしだい同じ流れに足す。
        app.conversations.catchUp(id).catch((error) => console.error(`端末で続けた分を読めなかった: ${String(error)}`));
        return sse(app, id, cursor, request.signal, url.searchParams.get("brief") === "1");
      }
      if (resource === "conversations" && id && action === "tools" && target && !targetAction) {
        if (!app.conversations.get(id)) return json({ error: "会話が無い" }, 404);
        await opened(app, id);
        const detail = toolDetail(app.conversations.log(id).read(), decodeURIComponent(target));
        return detail ? json(detail) : json({ error: "この操作の記録が無い" }, 404);
      }
      if (resource === "conversations" && id && action === "sessions") {
        const sessions = await app.conversations.sessions(id);
        return sessions ? json(sessions) : json({ error: "会話が無い" }, 404);
      }
      return json({ error: "not found" }, 404);
    }

    if (request.method === "POST") {
      if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) {
        return json({ error: "content-type は application/json にする" }, 415);
      }
      if (resource === "conversations" && !id) return json(app.conversations.create(), 201);
      if (resource === "attention" && id === "ack" && !action) {
        const body = (await request.json().catch(() => undefined)) as AckRequest | null | undefined;
        if (typeof body?.key !== "string" || typeof body.fingerprint !== "string") return json({ error: "key と fingerprint が要る" }, 400);
        app.attention.ack(body.key, body.fingerprint);
        return json(app.attention.state());
      }
      if (resource === "models" && !id) {
        const body = (await request.json().catch(() => undefined)) as ModelChoice | null | undefined;
        if (!body || typeof body !== "object") return json({ error: "本文が無い" }, 400);
        try {
          const settings = await app.models.choose(body);
          return settings ? json(settings) : json({ error: "使えないモデルか effort" }, 400);
        } catch (error) {
          console.error(`モデルを選べなかった: ${String(error)}`);
          return json({ error: `モデルを選べなかった（${String(error).slice(0, 200)}）` }, 503);
        }
      }
      if (resource === "conversations" && id && action === "messages" && target && targetAction === "cancel") {
        const response: CancelMessageResponse = { canceled: app.conversations.cancel(id, target) };
        return json(response);
      }
      if (resource === "conversations" && id && action === "jobs" && target && targetAction === "stop") {
        const response: StopResponse = { stopped: app.conversations.stopBot(id, target) };
        return json(response);
      }
      if (resource === "conversations" && id && action === "messages" && (!target || (target === "images" && !targetAction))) {
        const body = (await request.json().catch(() => undefined)) as SendMessageRequest | undefined;
        if (!body || typeof body.text !== "string") return json({ error: "text が無い" }, 400);
        if (body.messageId !== undefined && typeof body.messageId !== "string") return json({ error: "messageId が文字列でない" }, 400);
        const images: unknown = body.images ?? [];
        if (!Array.isArray(images) || !images.every((image) => typeof image?.mediaType === "string" && typeof image?.data === "string")) {
          return json({ error: "images の形が違う" }, 400);
        }
        const response: SendMessageResponse = await app.conversations.receive(id, body.text, body.messageId, images);
        return json(response, response.accepted ? 202 : 409);
      }
      if (resource === "conversations" && id && action === "stop") {
        const { scope = "reply" } = ((await request.json().catch(() => undefined)) ?? {}) as StopRequest;
        if (scope !== "reply" && scope !== "all") return json({ error: "scope は reply か all にする" }, 400);
        const response: StopResponse = { stopped: app.conversations.stop(id, scope) };
        return json(response);
      }
      return json({ error: "not found" }, 404);
    }

    return json({ error: "method not allowed" }, 405);
  };
}

export function createFetch(app: App, webRoot: string) {
  const handle = createHandler(app, webRoot);
  return async (request: Request): Promise<Response> => {
    // 投げたままにすると、見出しの無い応答になり、サイトの中継が「サーバーにつながらない」と読んで理由が消える。
    const response = await handle(request).catch((error) => {
      console.error(`${request.method} ${new URL(request.url).pathname} に失敗した: ${String(error)}`);
      return json({ error: `サーバーの中で失敗した（${String(error).slice(0, 300)}）` }, 500);
    });
    response.headers.set(SERVER_HEADER, "1");
    return response;
  };
}
