import { defineMiddleware } from "void";
import { authorize } from "../lib/access.ts";
import type { SiteEnv } from "../lib/env.ts";

export default defineMiddleware(async (c, next) => {
  const env = c.env as unknown as SiteEnv;
  const decision = await authorize(c.req.header("cf-access-jwt-assertion"), new URL(c.req.url).pathname, {
    teamDomain: env.CF_ACCESS_TEAM_DOMAIN,
    audience: env.CF_ACCESS_AUD,
    verifyClientId: env.VERIFY_CLIENT_ID,
  });
  if (!decision.ok) return c.json({ error: decision.error }, decision.status);
  return next();
});
