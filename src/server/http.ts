import { existsSync, statSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import { withReason } from "../shared/reason.ts";
import type { App } from "./app.ts";
import { answerApi, json } from "./routes.ts";

export function hostAllowed(host: string | null, port: number): boolean {
  if (host === null) return false;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

export function originAllowed(origin: string | null, method: string, allowed: string[]): boolean {
  if (origin === null) return method === "GET" || method === "HEAD";
  return allowed.includes(origin);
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
  return async (request: Request, clientPort?: number): Promise<Response> => {
    const url = new URL(request.url);
    const { port, allowedOrigins } = app.config;
    if (!hostAllowed(request.headers.get("host"), port)) return json({ error: "この Host では受け付けません" }, 403);
    if (!originAllowed(request.headers.get("origin"), request.method, allowedOrigins)) {
      return json({ error: "この Origin からは受け付けません" }, 403);
    }

    const path = url.pathname.split("/").filter((part) => part !== "");
    if (path[0] !== "api") {
      if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "not found" }, 404);
      return staticFile(webRoot, url.pathname) ?? json({ error: "画面がまだビルドされていません（bun run build）" }, 404);
    }
    return answerApi({ app, request, url, path: path.slice(1), clientPort });
  };
}

// ほかのサイトが画面を枠に埋めて、再生ボタンや許可のボタンを押させないようにする。
function unframeable(response: Response): Response {
  // 応答が自分の CSP を持つときは、置き換えずに足す。両方が効く。
  response.headers.append("content-security-policy", "frame-ancestors 'none'");
  response.headers.set("x-frame-options", "DENY");
  return response;
}

export function createFetch(app: App, webRoot: string) {
  const handle = createHandler(app, webRoot);
  return async (request: Request, server?: { requestIP: (request: Request) => { port: number } | null }): Promise<Response> => {
    const clientPort = server?.requestIP(request)?.port;
    // 投げたままにすると、画面に理由が出ない。
    const response = await handle(request, clientPort).catch((error) => {
      console.error(`${request.method} ${new URL(request.url).pathname} に失敗した: ${String(error)}`);
      return json({ error: withReason("サーバー内部の処理に失敗しました", String(error), 300) }, 500);
    });
    return unframeable(response);
  };
}
