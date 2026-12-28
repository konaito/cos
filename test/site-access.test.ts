import { beforeAll, describe, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTVerifyGetKey, SignJWT } from "jose";
import { authorize } from "../src/site/lib/access.ts";

const settings = { teamDomain: "https://team.example", audience: "aud-site", verifyClientId: "verify.access" };
let keys: JWTVerifyGetKey;
let sign: (claims: Record<string, unknown>, options?: { issuer?: string; audience?: string; expires?: number }) => Promise<string>;
let forged: string;

beforeAll(async () => {
  const real = await generateKeyPair("RS256");
  const fake = await generateKeyPair("RS256");
  keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(real.publicKey)), kid: "k", alg: "RS256" }] });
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

const statusOf = async (token: string | undefined, path = "/api/state") => {
  const decision = await authorize(token, path, settings, keys);
  return decision.ok ? 200 : decision.status;
};

describe("サイトの Worker の JWT の検証", () => {
  test("人のログインと検証用のトークンを通す", async () => {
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

  test("設定が欠けていれば通さない", async () => {
    const decision = await authorize(await sign({ email: "owner@example.com" }), "/", { ...settings, audience: undefined }, keys);
    expect(decision).toMatchObject({ ok: false, status: 500 });
  });
});
