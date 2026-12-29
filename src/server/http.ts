import { existsSync, statSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import { SERVER_HEADER } from "../shared/protocol.ts";
import type { App } from "./app.ts";
import { answerApi, json } from "./routes.ts";

export function hostAllowed(host: string | null, port: number, publicHosts: string[] = []): boolean {
  if (host === null) return false;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}` || publicHosts.includes(host);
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
    return answerApi({ app, request, url, path: path.slice(1), clientPort });
  };
}

export function createFetch(app: App, webRoot: string) {
  const handle = createHandler(app, webRoot);
  return async (request: Request, server?: { requestIP: (request: Request) => { port: number } | null }): Promise<Response> => {
    const clientPort = server?.requestIP(request)?.port;
    // 投げたままにすると、見出しの無い応答になり、サイトの中継が「サーバーにつながらない」と読んで理由が消える。
    const response = await handle(request, clientPort).catch((error) => {
      console.error(`${request.method} ${new URL(request.url).pathname} に失敗した: ${String(error)}`);
      return json({ error: `サーバーの中で失敗した（${String(error).slice(0, 300)}）` }, 500);
    });
    response.headers.set(SERVER_HEADER, "1");
    return response;
  };
}
