import { defineConfig } from "void/config";

// 値は、Workers Builds のビルド変数から読む。見本は docs/setup-site.md。
const REQUIRED = ["CLOUDFLARE_ACCOUNT_ID", "COS_SITE_DOMAIN", "CF_ACCESS_TEAM_DOMAIN", "CF_ACCESS_AUD", "VERIFY_CLIENT_ID", "COS_API_ORIGIN", "COS_API_CLIENT_ID"] as const;
const missing = REQUIRED.filter((name) => !process.env[name]);
if (process.env.WORKERS_CI && missing.length > 0) throw new Error(`ビルド変数が無い: ${missing.join("、")}`);

const siteVars = ["CF_ACCESS_TEAM_DOMAIN", "CF_ACCESS_AUD", "VERIFY_CLIENT_ID", "COS_API_ORIGIN", "COS_API_CLIENT_ID"] as const;
const domain = process.env.COS_SITE_DOMAIN;

export default defineConfig({
  sourceDir: "src/site",
  inference: {
    appType: "void",
    build: "bun run build:site",
  },
  worker: {
    compatibility_date: "2026-12-01",
    // 同じゾーンにあるサーバーの入口への fetch も、外からと同じく Cloudflare Access を通す
    // https://developers.cloudflare.com/workers/configuration/compatibility-flags/
    compatibility_flags: ["nodejs_compat", "global_fetch_strictly_public"],
    // 値が無いままのサイトは、どの要求も 500 で断る（src/site/lib/access.ts）。
    vars: Object.fromEntries(siteVars.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : []))),
  },
  cloudflare: {
    name: process.env.COS_SITE_WORKER || "cos",
    account_id: process.env.CLOUDFLARE_ACCOUNT_ID,
    workers_dev: false,
    preview_urls: false,
    routes: domain ? [{ pattern: domain, custom_domain: true }] : [],
    observability: { enabled: true },
  },
  routing: {
    alwaysUseHttps: true,
    notFound: "single-page-application",
    headers: {
      "/*": ["X-Frame-Options: DENY", "X-Content-Type-Options: nosniff", "Referrer-Policy: same-origin"],
      "/assets/*": ["Cache-Control: private, max-age=31536000, immutable"],
    },
  },
});
