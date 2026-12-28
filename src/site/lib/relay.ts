import { SERVER_HEADER, UNREACHABLE_CODE } from "../../shared/protocol.ts";

export type RelaySettings = { apiOrigin: string; clientId: string; clientSecret: string };

const FORWARDED_REQUEST_HEADERS = ["accept", "content-type", "last-event-id", "origin"];
const FORWARDED_RESPONSE_HEADERS = ["content-type", "content-security-policy", "cross-origin-resource-policy", "x-accel-buffering", "x-content-type-options"];

function unreachable(reason: string): Response {
  console.warn(`relay unreachable: ${reason}`);
  return Response.json(
    { error: "サーバーにつながらない", code: UNREACHABLE_CODE },
    { status: 503, headers: { "cache-control": "no-store" } },
  );
}

export async function relay(request: Request, settings: Partial<RelaySettings>, send: typeof fetch = fetch): Promise<Response> {
  const { apiOrigin, clientId, clientSecret } = settings;
  if (!apiOrigin || !clientId || !clientSecret) return unreachable("中継先かサービストークンの設定が無い");

  const source = new URL(request.url);
  if (!URL.canParse(apiOrigin)) return unreachable("中継先が URL でない");
  const target = new URL(source.pathname + source.search, apiOrigin);
  if (target.origin !== new URL(apiOrigin).origin || !target.pathname.startsWith("/api/")) {
    return Response.json({ error: "not found" }, { status: 404 });
  }

  const headers = new Headers({ "cf-access-client-id": clientId, "cf-access-client-secret": clientSecret });
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }

  let upstream: Response;
  try {
    upstream = await send(target, {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer(),
      redirect: "manual",
      signal: request.signal,
    });
  } catch (error) {
    return unreachable(String(error));
  }

  if (!upstream.headers.has(SERVER_HEADER)) {
    await upstream.body?.cancel();
    return unreachable(`CoS のサーバーではない応答 ${upstream.status}`);
  }

  const responseHeaders = new Headers({ "cache-control": "no-store, no-transform" });
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) responseHeaders.set(name, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}
