import { readSettings } from "../src/server/settings.ts";
import { SERVER_HEADER } from "../src/shared/protocol.ts";

// 公開している2つの入口を外から叩く。トークンは Keychain から読み、出力には出さない。
// 正しいトークンの行は、サーバーとトンネルが動いているときだけ通る。
type TokenName = "cos-site-worker" | "cos-verify" | "cos-void-deploy";
type Outcome = "access" | "worker" | "server";
type Check = { name: string; url: string; method?: string; token?: TokenName; headers?: Record<string, string>; want: { by: Outcome; status: number[] } };

const { apiHost, siteOrigin } = readSettings().service;
if (!apiHost || !siteOrigin) throw new Error("設定の service に apiHost と siteOrigin が要る");
const API = `https://${apiHost}`;
const SITE_ORIGIN = siteOrigin;
const FORGED = `${btoa('{"alg":"RS256","kid":"x"}')}.${btoa('{"email":"owner@example.com"}')}.AAAA`.replaceAll("=", "");

async function tokenHeaders(name: TokenName): Promise<Record<string, string>> {
  const proc = Bun.spawn(["security", "find-generic-password", "-a", process.env.USER ?? "", "-s", `cos.access.${name}`, "-w"], { stdout: "pipe", stderr: "ignore" });
  const raw = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) throw new Error(`Keychain に cos.access.${name} が無い`);
  const token = JSON.parse(raw) as { client_id: string; client_secret: string };
  return { "cf-access-client-id": token.client_id, "cf-access-client-secret": token.client_secret };
}

const blocked = { by: "access", status: [302, 401, 403] } as const;
const deny = { by: blocked.by, status: [...blocked.status] };
const json = { "content-type": "application/json", origin: SITE_ORIGIN };

const checks: Check[] = [SITE_ORIGIN, API].flatMap((base) => [
  { name: "未認証の /", url: `${base}/`, want: deny },
  { name: "未認証の /api/state", url: `${base}/api/state`, want: deny },
  { name: "未認証の POST", url: `${base}/api/conversations`, method: "POST", headers: json, want: deny },
  { name: "偽の JWT の見出し", url: `${base}/api/state`, headers: { "cf-access-jwt-assertion": FORGED, cookie: `CF_Authorization=${FORGED}` }, want: deny },
]);
checks.push(
  { name: "Worker 用のトークンでサイト", url: `${SITE_ORIGIN}/api/state`, token: "cos-site-worker", want: deny },
  { name: "デプロイ用のトークンでサイトの画面", url: `${SITE_ORIGIN}/`, token: "cos-void-deploy", want: { by: "worker", status: [403] } },
  { name: "デプロイ用のトークンでサイトの API", url: `${SITE_ORIGIN}/api/state`, token: "cos-void-deploy", want: { by: "worker", status: [403] } },
  { name: "検証用のトークンでサイトの画面", url: `${SITE_ORIGIN}/`, token: "cos-verify", want: { by: "worker", status: [200] } },
  { name: "検証用のトークンでサイトの API", url: `${SITE_ORIGIN}/api/state`, token: "cos-verify", want: { by: "worker", status: [200] } },
  { name: "検証用のトークンでサイトに Origin の無い POST", url: `${SITE_ORIGIN}/api/conversations`, method: "POST", token: "cos-verify", headers: { "content-type": "application/json" }, want: { by: "worker", status: [403] } },
  { name: "デプロイ用のトークンで cos-api", url: `${API}/api/state`, token: "cos-void-deploy", want: deny },
  { name: "Worker 用のトークンで cos-api", url: `${API}/api/state`, token: "cos-site-worker", want: { by: "server", status: [200] } },
  { name: "検証用のトークンで cos-api", url: `${API}/api/state`, token: "cos-verify", want: { by: "server", status: [200] } },
);

async function look(check: Check): Promise<{ by: Outcome; status: number }> {
  const auth = check.token ? await tokenHeaders(check.token) : {};
  const response = await fetch(check.url, {
    method: check.method ?? "GET",
    headers: { ...check.headers, ...auth },
    body: check.method === "POST" ? "{}" : undefined,
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
  const body = await response.text();
  const fromAccess = (response.headers.get("location") ?? "").includes(".cloudflareaccess.com/") || /Cloudflare Access/.test(body) || response.headers.has("cf-access-domain");
  return { by: response.headers.has(SERVER_HEADER) ? "server" : fromAccess ? "access" : "worker", status: response.status };
}

const only = Bun.argv[2];
const selected = checks.filter((check) => only === undefined || new URL(check.url).hostname === only);
const results = await Promise.all(selected.map(async (check) => ({ check, got: await look(check).catch((error: unknown) => ({ by: "通信の失敗" as const, status: 0, error: String(error) })) })));
let ok = selected.length > 0;
for (const { check, got } of results) {
  const pass = got.by === check.want.by && check.want.status.includes(got.status);
  ok &&= pass;
  console.log(`${pass ? "OK" : "NG"} ${new URL(check.url).hostname} ${check.name}: ${got.by} ${got.status}（見込み ${check.want.by} ${check.want.status.join("か")}）`);
}
console.log(ok ? "OK" : "NG");
process.exit(ok ? 0 : 1);
