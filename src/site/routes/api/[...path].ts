import { defineHandler } from "void";
import type { SiteEnv } from "../../lib/env.ts";
import { relay } from "../../lib/relay.ts";

function forward(request: Request, env: SiteEnv): Promise<Response> {
  return relay(request, {
    apiOrigin: env.COS_API_ORIGIN,
    clientId: env.COS_API_CLIENT_ID,
    clientSecret: env.COS_API_CLIENT_SECRET,
  });
}

export const GET = defineHandler((c) => forward(c.req.raw, c.env as unknown as SiteEnv));
export const POST = defineHandler((c) => forward(c.req.raw, c.env as unknown as SiteEnv));
