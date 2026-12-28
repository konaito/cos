import { describe, expect, test } from "bun:test";
import { relay } from "../src/site/lib/relay.ts";

const settings = { apiOrigin: "https://api.example", clientId: "worker.access", clientSecret: "s3cret" };

function capture(respond: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit; headers: Headers }[] = [];
  const send = (async (url: URL, init: RequestInit) => {
    calls.push({ url: String(url), init, headers: new Headers(init.headers) });
    return respond();
  }) as unknown as typeof fetch;
  return { calls, send };
}

const fromCos = (body: BodyInit | null, init: ResponseInit = {}) =>
  new Response(body, { ...init, headers: { "x-cos-server": "1", "content-type": "application/json", ...init.headers } });

describe("サイトの Worker の中継", () => {
  test("要る見出しだけを渡し、利用者の認証の見出しは渡さない", async () => {
    const { calls, send } = capture(() => fromCos("{}", { status: 201, headers: { "set-cookie": "a=b" } }));
    const request = new Request("https://site.example/api/conversations?x=1", {
      method: "POST",
      body: "{}",
      headers: {
        "content-type": "application/json",
        origin: "https://site.example",
        "last-event-id": "7",
        cookie: "CF_Authorization=user",
        "cf-access-jwt-assertion": "user-jwt",
        "cf-access-client-id": "spoofed",
        "x-forwarded-host": "evil.example",
      },
    });
    const response = await relay(request, settings, send);
    expect(response.status).toBe(201);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(calls[0]?.url).toBe("https://api.example/api/conversations?x=1");
    expect(calls[0]?.init.redirect).toBe("manual");
    expect(Object.fromEntries(calls[0]?.headers ?? [])).toEqual({
      "cf-access-client-id": "worker.access",
      "cf-access-client-secret": "s3cret",
      "content-type": "application/json",
      "last-event-id": "7",
      origin: "https://site.example",
    });
  });

  test("Origin が無い要求に Origin を補わない", async () => {
    const { calls, send } = capture(() => fromCos("{}"));
    await relay(new Request("https://site.example/api/state"), settings, send);
    expect(calls[0]?.headers.has("origin")).toBe(false);
  });

  test("サーバーのエラーはそのまま返す", async () => {
    const { send } = capture(() => fromCos('{"error":"会話が無い"}', { status: 404 }));
    const response = await relay(new Request("https://site.example/api/conversations/x"), settings, send);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "会話が無い" });
  });

  test("Access の転送、トンネルの停止、通信の失敗は、つながらないとして返す", async () => {
    const cases = [
      () => new Response(null, { status: 302, headers: { location: "https://team.example/login" } }),
      () => new Response("<html>login</html>", { status: 200, headers: { "content-type": "text/html" } }),
      () => new Response("error 1033", { status: 530 }),
      () => Promise.reject(new Error("network")),
    ];
    for (const respond of cases) {
      const response = await relay(new Request("https://site.example/api/state"), settings, capture(respond).send);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "サーバーにつながらない", code: "server_unreachable" });
    }
  });

  test("設定が無ければ送らない。/api/ の外へも送らない", async () => {
    const { calls, send } = capture(() => fromCos("{}"));
    expect((await relay(new Request("https://site.example/api/state"), { ...settings, clientSecret: undefined }, send)).status).toBe(503);
    expect((await relay(new Request("https://site.example/other"), settings, send)).status).toBe(404);
    expect((await relay(new Request("https://site.example//evil.example/api/x"), settings, send)).status).toBe(404);
    expect(calls).toHaveLength(0);
  });

  test("流れてくる本文を、終わりを待たずに渡す", async () => {
    let push = (_text: string) => {};
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (text) => controller.enqueue(new TextEncoder().encode(text));
      },
    });
    const { send } = capture(() => fromCos(body, { headers: { "content-type": "text/event-stream" } }));
    const response = await relay(new Request("https://site.example/api/conversations/x/events"), settings, send);
    const reader = response.body?.getReader();
    push("data: 1\n\n");
    expect(new TextDecoder().decode((await reader?.read())?.value)).toBe("data: 1\n\n");
    push("data: 2\n\n");
    expect(new TextDecoder().decode((await reader?.read())?.value)).toBe("data: 2\n\n");
    await reader?.cancel();
  });
});
