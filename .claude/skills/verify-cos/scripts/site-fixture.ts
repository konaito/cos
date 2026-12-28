import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

// ビルドしたサイトの Worker を workerd で動かし、前に偽の Cloudflare Access、後ろに偽のトンネルを置く。
// 使い方: bun site-fixture.ts <サイトのポート> <CoS のサーバーのポート> <公開 Host>
// POST /__fixture/tunnel?up=0|1 でトンネルを切る・戻す。切ると、流れている応答も切れる。
const [sitePort, serverPort, publicHost] = process.argv.slice(2);
if (!sitePort || !serverPort || !publicHost) throw new Error("引数が足りない");

const REPO = resolve(import.meta.dir, "../../../..");
const WORKER = join(REPO, "dist", "ssr");
const CLIENT = { id: "fixture-worker.access", secret: "fixture-secret" };
const AUDIENCE = "fixture-aud";

const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "fixture", alg: "RS256", use: "sig" };
const access = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ keys: [jwk] }) });
const teamDomain = `http://127.0.0.1:${access.port}`;

let up = true;
let live = new AbortController();
const tunnel = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  async fetch(request) {
    if (request.headers.get("cf-access-client-id") !== CLIENT.id || request.headers.get("cf-access-client-secret") !== CLIENT.secret) {
      return new Response("Cloudflare Access", { status: 403 });
    }
    if (!up) return new Response("error 1033", { status: 530 });
    const headers = new Headers(request.headers);
    headers.set("host", publicHost);
    const url = new URL(request.url);
    try {
      return await fetch(`http://127.0.0.1:${serverPort}${url.pathname}${url.search}`, {
        method: request.method,
        headers,
        body: request.method === "GET" ? undefined : await request.arrayBuffer(),
        signal: AbortSignal.any([request.signal, live.signal]),
      });
    } catch {
      return new Response("Bad gateway", { status: 502 });
    }
  },
});

const built = JSON.parse(readFileSync(join(WORKER, "wrangler.json"), "utf8")) as {
  compatibility_date: string;
  compatibility_flags: string[];
  assets: { not_found_handling: "single-page-application" };
};
const moduleFiles = ["index.js", ...readdirSync(join(WORKER, "assets")).filter((file) => file.endsWith(".js")).map((file) => `assets/${file}`)];
const worker = new Miniflare(
  convertV4MiniflareOptions({
    modulesRoot: WORKER,
    modules: moduleFiles.map((file) => ({ type: "ESModule" as const, path: join(WORKER, file) })),
    compatibilityDate: built.compatibility_date,
    compatibilityFlags: built.compatibility_flags.filter((flag) => flag !== "global_fetch_strictly_public"),
    bindings: {
      CF_ACCESS_TEAM_DOMAIN: teamDomain,
      CF_ACCESS_AUD: AUDIENCE,
      VERIFY_CLIENT_ID: "fixture-verify.access",
      COS_API_ORIGIN: `http://127.0.0.1:${tunnel.port}`,
      COS_API_CLIENT_ID: CLIENT.id,
      COS_API_CLIENT_SECRET: CLIENT.secret,
    },
    assets: {
      directory: join(REPO, "dist", "client"),
      binding: "ASSETS",
      routerConfig: { invoke_user_worker_ahead_of_assets: true, has_user_worker: true },
      assetConfig: { not_found_handling: built.assets.not_found_handling, html_handling: "auto-trailing-slash" },
    },
  }),
);
const workerUrl = await worker.ready;

const site = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(sitePort),
  idleTimeout: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/__fixture/tunnel" && request.method === "POST") {
      up = url.searchParams.get("up") === "1";
      if (!up) {
        live.abort();
        live = new AbortController();
      }
      return Response.json({ up });
    }
    const headers = new Headers(request.headers);
    if (url.searchParams.get("as") !== "nobody") {
      const token = new SignJWT({ email: "owner@example.com" }).setProtectedHeader({ alg: "RS256", kid: "fixture" });
      headers.set("cf-access-jwt-assertion", await token.setIssuer(teamDomain).setAudience(AUDIENCE).setExpirationTime("5m").sign(privateKey));
    }
    headers.set("x-forwarded-proto", "https");
    headers.set("accept-encoding", "identity");
    return fetch(new URL(url.pathname + url.search, workerUrl), {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer(),
      redirect: "manual",
      signal: request.signal,
    });
  },
});
console.log(`site-fixture http://127.0.0.1:${site.port}`);
process.on("SIGTERM", async () => {
  await worker.dispose();
  process.exit(0);
});
