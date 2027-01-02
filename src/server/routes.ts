import type { AckRequest } from "../shared/attention.ts";
import type { CancelMessageResponse, ModelChoice, PermitDecision, RetryRequest, RunCommandRequest, RunCommandResponse, SendMessageRequest, SendMessageResponse, StopRequest, StopResponse } from "../shared/protocol.ts";
import { SUGGEST_PATH, WARM_PATH, type SuggestRequest, type WarmRequest } from "../shared/launcher.ts";
import { SEARCH_QUERY_LIMIT, type SearchRequest } from "../shared/search.ts";
import { SETTINGS_PATH } from "../shared/settings.ts";
import type { App } from "./app.ts";
import { toolDetail } from "./brief.ts";
import { floorOf } from "./floor.ts";
import { imageFile } from "./images.ts";
import { uploadedFile } from "./uploads.ts";
import { saveSettings, settingsView, SettingsRefused } from "./settingsscreen.ts";
import { sse } from "./sse.ts";
import { workImage } from "./workimage.ts";
import { workRoot } from "./workplace.ts";

// /api の1つの要求。path は /api より後ろを / で分けた物。
type Call = { app: App; request: Request; url: URL; path: string[]; clientPort?: number };

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

const notFound = () => json({ error: "not found" }, 404);
const noConversation = () => json({ error: "会話がありません" }, 404);

const bodyOf = async <T>(request: Request) => (await request.json().catch(() => undefined)) as T | null | undefined;

// 立て直しや続きの取り込みに失敗しても、いまある控えは見せる。次に開いたときにもう一度試す。
async function opened(app: App, id: string): Promise<void> {
  await app.conversations.open(id).catch((error) => console.error(`会話 ${id} を開けなかった: ${String(error)}`));
}

// Host、Origin の確かめは http.ts が先に済ませている。
export function answerApi(call: Call): Response | Promise<Response> {
  const { method } = call.request;
  if (method === "GET") return call.path[0] === "conversations" ? readConversation(call) : read(call);
  if (method !== "POST") return json({ error: "method not allowed" }, 405);
  if (!(call.request.headers.get("content-type") ?? "").startsWith("application/json")) {
    return json({ error: "content-type は application/json にする" }, 415);
  }
  return call.path[0] === "conversations" ? writeConversation(call) : write(call);
}

async function read(call: Call): Promise<Response> {
  const { app, url, path } = call;
  const [resource, id, action] = path;
  if (resource === "attention" || resource === "bots") await app.conversations.warm();
  if (!id) {
    if (resource === "state") return json(app.state());
    if (`/api/${resource}` === SETTINGS_PATH) return readSettingsScreen(call);
    if (resource === "bots") return json(app.bots());
    if (resource === "attention") return json(app.attention.state());
    if (resource === "models") return answerModels(() => app.models.saved().then(() => app.models.settings()));
    if (resource === "permits") return json(floorOf(app.config).permits.list());
    if (resource === "files") return readWorkImage(app, url.searchParams.get("path") ?? "");
  } else if (!action) {
    if (resource === "models" && id === "bots") return answerModels(() => app.models.saved().then(() => app.models.botSettings(app.botDefaults())));
    if (resource === "bots") {
      const bot = app.bot(decodeURIComponent(id));
      return bot ? json(bot) : json({ error: "bot がありません" }, 404);
    }
    if (resource === "images") return readImage(app, id);
    if (resource === "uploads") return readUpload(app, id);
  }
  return notFound();
}

async function answerModels(work: () => Promise<unknown>): Promise<Response> {
  try {
    return json(await work());
  } catch (error) {
    console.error(`モデルの選択を読めなかった: ${String(error)}`);
    return json({ error: "モデルの選択を読めなかった" }, 503);
  }
}

function readImage(app: App, name: string): Response {
  const image = imageFile(app.config.home, name);
  if (!image) return json({ error: "画像が無い" }, 404);
  return new Response(Bun.file(image.path), { headers: { "content-type": image.type, "x-content-type-options": "nosniff", "cache-control": "private, max-age=31536000, immutable" } });
}

function readUpload(app: App, stored: string): Response {
  const found = uploadedFile(app.config.home, stored);
  if (!found) return json({ error: "ファイルが無い" }, 404);
  return new Response(Bun.file(found.path), { headers: { "content-type": found.type, "content-disposition": "attachment", "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin", "cache-control": "no-store" } });
}

function readWorkImage(app: App, path: string): Response {
  const image = workImage(workRoot(app.config.space), path);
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

async function readConversation({ app, request, url, path }: Call): Promise<Response> {
  const { conversations } = app;
  const [, id, action, target, targetAction] = path;
  if (!id) return json(conversations.list());
  if (!action) {
    const conversation = conversations.get(id);
    return conversation ? json(conversation) : noConversation();
  }
  if (action === "log") {
    if (!conversations.get(id)) return noConversation();
    const after = Number(url.searchParams.get("after") ?? 0);
    await opened(app, id);
    return json(conversations.log(id).read(Number.isFinite(after) ? after : 0));
  }
  if (action === "events") {
    if (!conversations.get(id)) return noConversation();
    const cursor = request.headers.get("last-event-id") ?? url.searchParams.get("after") ?? "0";
    await opened(app, id);
    // 控えを先に流す。ターミナルで続けた分は、読み終わりしだい同じ流れに足す。
    // Bun は、返事の前に始めた同期の処理が終わるまで返事を送らないので、後の順番に回す。
    setImmediate(() => conversations.catchUp(id).catch((error) => console.error(`ターミナルで続けた分を読み込めなかった: ${String(error)}`)));
    return sse(conversations.log(id), cursor, request.signal, url.searchParams.get("brief") === "1", url.searchParams.get("slept") === "1");
  }
  if (action === "tools" && target && !targetAction) {
    if (!conversations.get(id)) return noConversation();
    await opened(app, id);
    const detail = toolDetail(conversations.log(id).read(), decodeURIComponent(target));
    return detail ? json(detail) : json({ error: "この操作の記録が無い" }, 404);
  }
  if (action === "sessions") {
    const sessions = await conversations.sessions(id);
    return sessions ? json(sessions) : noConversation();
  }
  return notFound();
}

// 持ち主が画面で押す口（許可、コマンドの実行）。Host と Origin だけでは bot の curl を止められないので、
// ブラウザ自身が付ける見出しと、つないできたプロセスも確かめる。
async function refusedPress({ app, request, clientPort }: Call): Promise<string | undefined> {
  const { port } = app.config;
  const host = request.headers.get("host");
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return "サーバーの Mac で開いた画面からだけ押せます";
  // ブラウザは、同じ Origin の GET には Origin を付けない。
  if ((request.method !== "GET" && request.headers.get("origin") !== `http://${host}`) || request.headers.get("sec-fetch-site") !== "same-origin") return "この画面の操作ではないので受け付けません";
  return app.commandCaller(clientPort);
}

// 設定には持ち主の事情が入るので、読むのも保存と同じ相手にだけ許す。
async function readSettingsScreen(call: Call): Promise<Response> {
  const refused = await refusedPress(call);
  return refused ? json({ error: refused }, 403) : answerSettings(() => settingsView(call.app.config));
}

async function writeSettingsScreen(call: Call): Promise<Response> {
  const refused = await refusedPress(call);
  if (refused) return json({ error: refused }, 403);
  const body = await bodyOf<unknown>(call.request);
  return answerSettings(() => {
    saveSettings(call.app.config, body);
    return settingsView(call.app.config);
  });
}

function answerSettings(work: () => unknown): Response {
  try {
    return json(work());
  } catch (error) {
    if (error instanceof SettingsRefused) return json({ error: error.message }, error.status);
    throw error;
  }
}

async function decidePermit(call: Call, id: string): Promise<Response> {
  const refused = await refusedPress(call);
  if (refused) return json({ error: refused }, 403);
  const body = await bodyOf<PermitDecision>(call.request);
  if (typeof body?.allow !== "boolean") return json({ error: "allow が要る" }, 400);
  const { permits } = floorOf(call.app.config);
  return permits.decide(id, body.allow) ? json(permits.list()) : json({ error: "この許可待ちは、もうありません" }, 404);
}

async function write(call: Call): Promise<Response> {
  const { app, request, path } = call;
  const [resource, id, action] = path;
  if (resource === "permits" && id && !action) return decidePermit(call, id);
  if (`/api/${resource}` === SETTINGS_PATH && !id) return writeSettingsScreen(call);
  if (resource === "attention" && id === "ack" && !action) {
    const body = await bodyOf<AckRequest>(request);
    if (typeof body?.key !== "string" || typeof body.fingerprint !== "string") return json({ error: "key と fingerprint が要る" }, 400);
    app.attention.ack(body.key, body.fingerprint);
    return json(app.attention.state());
  }
  if (resource === "search" && !id) return search(app, await bodyOf<SearchRequest>(request), request.signal);
  if (`/api/${resource}/${id}` === SUGGEST_PATH && !action) return suggest(app, await bodyOf<SuggestRequest>(request), request.signal);
  if (`/api/${resource}/${id}` === WARM_PATH && !action) return warm(app, await bodyOf<WarmRequest>(request));
  if (resource === "models" && !id) return chooseModel(call);
  if (resource === "models" && id === "bots" && action && path.length === 3) return chooseModel(call, decodeURIComponent(action));
  return notFound();
}

async function search(app: App, body: SearchRequest | null | undefined, signal: AbortSignal): Promise<Response> {
  const query = typeof body?.query === "string" ? body.query.trim() : "";
  if (query === "" || query.length > SEARCH_QUERY_LIMIT) return json({ error: `query は1〜${SEARCH_QUERY_LIMIT}字にする` }, 400);
  return json(await app.search(query, signal));
}

async function suggest(app: App, body: SuggestRequest | null | undefined, signal: AbortSignal): Promise<Response> {
  if (typeof body?.text !== "string") return json({ error: "text が無い" }, 400);
  return json(await app.suggest(body.text, signal));
}

// 起こし終わりは待たせない。
function warm(app: App, body: WarmRequest | null | undefined): Response {
  if (body?.drop === true) app.cool();
  else void app.warm();
  return json({}, 202);
}

// bot が自分のプロバイダーやモデルを切り替えないように、持ち主が画面で押す口と同じ確かめを通す。bot が無ければ CoS の分。
function chooseModel(call: Call, name?: string): Promise<Response> {
  const checked: Promise<Checked> = refusedPress(call).then(async (refused) => ({ refused, body: refused ? undefined : await bodyOf<ModelChoice>(call.request) }));
  return call.app.models.inOrder(checked, { refused: "持ち主の操作かを確かめ終わりませんでした。もう一度選んでください" }, (result) => saveModel(call.app, result, name));
}

type Checked = { refused?: string; body?: ModelChoice | null };

async function saveModel(app: App, { refused, body }: Checked, name?: string): Promise<Response> {
  if (refused) return json({ error: refused }, 403);
  if (!body || typeof body !== "object") return json({ error: "本文が無い" }, 400);
  const bot = app.botDefaults().find((candidate) => candidate.name === name);
  if (name !== undefined && !bot) return json({ error: "bot がありません" }, 404);
  try {
    const result = await app.models.choose(body, bot);
    if (result) return json({ error: result.refused }, 400);
    return json(bot ? await app.models.botSettings(app.botDefaults()) : await app.models.settings());
  } catch (error) {
    console.error(`モデルを選べなかった: ${String(error)}`);
    return json({ error: `モデルを選べなかった（${String(error).slice(0, 200)}）` }, 503);
  }
}

async function writeCommand(call: Call): Promise<Response> {
  const { app, request, path } = call;
  const [, id, , commandId, action] = path;
  const refused = await refusedPress(call);
  if (refused) return json({ error: refused }, 403);
  if (!commandId) {
    const body = await bodyOf<RunCommandRequest>(request);
    if (!Number.isInteger(body?.textSeq) || !Number.isInteger(body?.offset) || typeof body?.code !== "string") return json({ error: "textSeq、offset、code が要る" }, 400);
    const result = await app.conversations.runCommand(id!, body!.textSeq, body!.offset, body!.code);
    return "reason" in result ? json({ error: result.reason }, 409) : json(result satisfies RunCommandResponse, 202);
  }
  if (action === "stop") return json({ stopped: app.conversations.stopCommand(id!, commandId) } satisfies StopResponse);
  if (action === "clear") return json({ cleared: app.conversations.clearCommand(id!, commandId) });
  return notFound();
}

async function writeConversation(call: Call): Promise<Response> {
  const { app, request, path } = call;
  const { conversations } = app;
  const [, id, action, target, targetAction] = path;
  if (!id) return json(conversations.create(), 201);
  if (action === "commands") return writeCommand(call);
  if (action === "messages" && target && targetAction === "cancel") {
    return json({ canceled: conversations.cancel(id, target) } satisfies CancelMessageResponse);
  }
  if (action === "jobs" && target && targetAction === "stop") {
    return json({ stopped: conversations.stopBot(id, target) } satisfies StopResponse);
  }
  if (action === "messages" && (!target || ((target === "images" || target === "files") && !targetAction))) {
    return receive(app, id, await bodyOf<SendMessageRequest>(request));
  }
  if (action === "retry" && !target) {
    const body = await bodyOf<RetryRequest>(request);
    if (!Number.isInteger(body?.seq)) return json({ error: "seq が要る" }, 400);
    const result = await conversations.retry(id, body!.seq);
    return "reason" in result ? json({ error: result.reason }, 409) : json(result, 202);
  }
  if (action === "stop") {
    const { scope = "reply" } = (await bodyOf<StopRequest>(request)) ?? {};
    if (scope !== "reply" && scope !== "all") return json({ error: "scope は reply か all にする" }, 400);
    return json({ stopped: conversations.stop(id, scope) } satisfies StopResponse);
  }
  return notFound();
}

async function receive(app: App, id: string, body: SendMessageRequest | null | undefined): Promise<Response> {
  if (!body || typeof body.text !== "string") return json({ error: "text が無い" }, 400);
  if (body.messageId !== undefined && typeof body.messageId !== "string") return json({ error: "messageId が文字列でない" }, 400);
  const images: unknown = body.images ?? [];
  if (!Array.isArray(images) || !images.every((image) => typeof image?.mediaType === "string" && typeof image?.data === "string")) {
    return json({ error: "images の形が違う" }, 400);
  }
  const files: unknown = body.files ?? [];
  if (!Array.isArray(files) || !files.every((file) => typeof file?.name === "string" && typeof file?.data === "string")) {
    return json({ error: "files の形が違う" }, 400);
  }
  const response: SendMessageResponse = await app.conversations.receive(id, body.text, body.messageId, images, files);
  return json(response, response.accepted ? 202 : 409);
}
