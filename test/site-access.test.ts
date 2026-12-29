import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTVerifyGetKey, SignJWT } from "jose";
import { authorize } from "../src/site/lib/access.ts";
import middleware from "../src/site/middleware/01.access.ts";

const settings = { teamDomain: "https://team.example", audience: "aud-site", verifyClientId: "verify.access", ownerEmail: "owner@example.com" };
let keys: JWTVerifyGetKey;
let sign: (claims: Record<string, unknown>, options?: { issuer?: string; audience?: string; expires?: number }) => Promise<string>;
let forged: string;
let jwks: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  const real = await generateKeyPair("RS256");
  const fake = await generateKeyPair("RS256");
  const published = { keys: [{ ...(await exportJWK(real.publicKey)), kid: "k", alg: "RS256" }] };
  keys = createLocalJWKSet(published);
  jwks = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(published) });
  const build = (key: CryptoKey) => (claims: Record<string, unknown>, options: { issuer?: string; audience?: string; expires?: number } = {}) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "k" })
      .setIssuer(options.issuer ?? settings.teamDomain)
      .setAudience(options.audience ?? settings.audience)
      .setExpirationTime(options.expires ?? Math.floor(Date.now() / 1000) + 60)
      .sign(key);
  sign = build(real.privateKey);
  forged = await build(fake.privateKey)({ email: "owner@example.com" });
});

afterAll(() => jwks.stop(true));

const statusOf = async (token: string | undefined, path = "/api/state", overrides: { ownerEmail?: string | undefined } = {}) => {
  const decision = await authorize(token, path, { ...settings, ...overrides }, keys);
  return decision.ok ? 200 : decision.status;
};

describe("サイトの Worker の JWT の検証", () => {
  test("持ち主のログインと検証用のトークンを通す", async () => {
    expect(await statusOf(await sign({ email: "owner@example.com" }))).toBe(200);
    expect(await statusOf(await sign({ common_name: "verify.access" }))).toBe(200);
  });

  test("JWT が無い、別の鍵、別の発行者、別のアプリ、期限切れを止める", async () => {
    expect(await statusOf(undefined)).toBe(401);
    expect(await statusOf("not-a-jwt")).toBe(403);
    expect(await statusOf(forged)).toBe(403);
    expect(await statusOf(await sign({ email: "owner@example.com" }, { issuer: "https://other.example" }))).toBe(403);
    expect(await statusOf(await sign({ email: "owner@example.com" }, { audience: "aud-other" }))).toBe(403);
    expect(await statusOf(await sign({ email: "owner@example.com" }, { expires: 1 }))).toBe(403);
  });

  test("ほかのサービストークンは void のデプロイの確認だけに通す", async () => {
    const deploy = await sign({ common_name: "deploy.access" });
    expect(await statusOf(deploy)).toBe(403);
    expect(await statusOf(deploy, "/")).toBe(403);
    expect(await statusOf(deploy, "/__void/ready")).toBe(200);
    expect(await statusOf(await sign({}))).toBe(403);
  });

  test("持ち主でない人のログインは、どのパスでも通さない", async () => {
    const other = await sign({ email: "other@example.com" });
    for (const path of ["/", "/api/state", "/assets/index.js", "/__void/ready"]) {
      expect(await authorize(other, path, settings, keys)).toMatchObject({ ok: false, status: 403, notOwner: true });
    }
    expect(await statusOf(await sign({ email: "owner@example.com.evil.example" }))).toBe(403);
    expect(await statusOf(await sign({ email: " owner@example.com" }))).toBe(403);
  });

  test("持ち主の照合は、ASCII の大文字と小文字と、設定の前後の空白だけを同じとみなす", async () => {
    expect(await statusOf(await sign({ email: "Owner@Example.com" }))).toBe(200);
    expect(await statusOf(await sign({ email: "owner@example.com" }), "/", { ownerEmail: " OWNER@example.com\n" })).toBe(200);
    // U+212A（ケルビン記号）は、toLowerCase では k になる
    expect(await statusOf(await sign({ email: "\u212Aim@example.com" }), "/", { ownerEmail: "kim@example.com" })).toBe(403);
  });

  test("持ち主の設定が無いか空なら、人は誰も通さない。サービストークンは変わらない", async () => {
    for (const ownerEmail of [undefined, "", "  "]) {
      expect(await statusOf(await sign({ email: "owner@example.com" }), "/", { ownerEmail })).toBe(403);
      expect(await statusOf(await sign({ email: "  " }), "/", { ownerEmail })).toBe(403);
      expect(await statusOf(await sign({ common_name: "verify.access" }), "/api/state", { ownerEmail })).toBe(200);
      expect(await statusOf(await sign({ common_name: "deploy.access" }), "/__void/ready", { ownerEmail })).toBe(200);
      expect(await statusOf(await sign({ common_name: "deploy.access" }), "/api/state", { ownerEmail })).toBe(403);
    }
  });

  test("設定が欠けていれば通さない", async () => {
    const decision = await authorize(await sign({ email: "owner@example.com" }), "/", { ...settings, audience: undefined }, keys);
    expect(decision).toMatchObject({ ok: false, status: 500 });
  });
});

describe("サイトの Worker の middleware", () => {
  async function send(path: string, claims: Record<string, unknown> | string | undefined, ownerEmail = "owner@example.com") {
    const teamDomain = `http://127.0.0.1:${jwks.port}`;
    const token = typeof claims === "object" ? await sign(claims, { issuer: teamDomain }) : claims;
    let passed = false;
    const context = {
      env: { CF_ACCESS_TEAM_DOMAIN: teamDomain, CF_ACCESS_AUD: settings.audience, VERIFY_CLIENT_ID: settings.verifyClientId, COS_OWNER_EMAIL: ownerEmail },
      req: { url: `https://site.example${path}`, header: () => token },
      json: (body: unknown, status: number, headers: Record<string, string>) => Response.json(body, { status, headers }),
    };
    const answer = await middleware(context as never, async () => {
      passed = true;
    });
    return { passed, response: answer as Response | undefined };
  }

  test("持ち主と検証用のトークンだけを次へ渡す", async () => {
    expect((await send("/api/state", { email: "owner@example.com" })).passed).toBe(true);
    expect((await send("/", { email: "owner@example.com" })).passed).toBe(true);
    expect((await send("/api/state", { common_name: "verify.access" }, "")).passed).toBe(true);
  });

  test("持ち主でない人には、API は JSON の 403、ほかは権限が無い画面を返す", async () => {
    const api = await send("/api/state", { email: "other@example.com" });
    expect([api.passed, api.response?.status]).toEqual([false, 403]);
    expect(await api.response?.json()).toEqual({ error: "この画面を使う権限がありません" });
    for (const path of ["/", "/conversations/x", "/assets/index.js"]) {
      const page = await send(path, { email: "other@example.com" });
      expect([page.passed, page.response?.status]).toEqual([false, 403]);
      expect(page.response?.headers.get("cache-control")).toBe("no-store");
      const body = (await page.response?.text()) ?? "";
      expect(body).toContain('data-part="not-owner"');
      expect(body).not.toContain("@");
      expect(body).not.toContain("<script");
    }
  });

  test("持ち主の設定が空なら持ち主も止め、JWT が無いか不正なら画面も返さない", async () => {
    expect((await send("/api/state", { email: "owner@example.com" }, "")).response?.status).toBe(403);
    const none = await send("/", undefined);
    expect([none.passed, none.response?.status]).toEqual([false, 401]);
    const broken = await send("/", "not-a-jwt");
    expect([broken.passed, broken.response?.status]).toEqual([false, 403]);
  });
});
