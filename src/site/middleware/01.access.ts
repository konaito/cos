import { defineMiddleware } from "void";
import { authorize } from "../lib/access.ts";
import type { SiteEnv } from "../lib/env.ts";
import { notOwnerPage } from "../lib/notOwner.ts";

export default defineMiddleware(async (c, next) => {
  const env = c.env as unknown as SiteEnv;
  const path = new URL(c.req.url).pathname;
  const decision = await authorize(c.req.header("cf-access-jwt-assertion"), path, {
    teamDomain: env.CF_ACCESS_TEAM_DOMAIN,
    audience: env.CF_ACCESS_AUD,
    verifyClientId: env.VERIFY_CLIENT_ID,
    ownerEmail: env.COS_OWNER_EMAIL,
  });
  // 断るときに 404 を返さない。void は 404 の応答を、静的アセットの配信に置き換える。
  if (!decision.ok) {
    if (decision.notOwner && !path.startsWith("/api/")) return notOwnerPage();
    return c.json({ error: decision.error }, decision.status, { "cache-control": "no-store" });
  }
  return next();
});
