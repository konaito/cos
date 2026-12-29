import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { createFetch } from "../src/server/http.ts";
import { ROOT } from "./support.ts";

let home: string;
let app: App;
let fetch: (request: Request) => Promise<Response>;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cos-http-"));
  app = new App(loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), agentsRoot: ROOT }));
  fetch = createFetch(app, join(home, "web"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const get = (path: string, headers: Record<string, string> = {}) => {
  const host = `127.0.0.1:${app.config.port}`;
  return fetch(new Request(`http://${host}${path}`, { headers: { host, ...headers } }));
};

test("どの応答も、ほかのページの枠には入れさせない", async () => {
  mkdirSync(join(home, "web"), { recursive: true });
  writeFileSync(join(home, "web", "index.html"), "<!doctype html><title>CoS</title>");
  const picture = join(app.config.space, "work", "shape.svg");
  mkdirSync(join(app.config.space, "work"), { recursive: true });
  writeFileSync(picture, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const responses = {
    top: await get("/"),
    fallback: await get("/c/c-1"),
    file: await get("/index.html"),
    api: await get("/api/state"),
    missing: await get("/api/none"),
    refused: await get("/", { host: "evil.example" }),
    svg: await get(`/api/files?path=${encodeURIComponent(picture)}`),
  };
  for (const [name, response] of Object.entries(responses)) {
    expect([name, response.headers.get("content-security-policy")]).toEqual([name, expect.stringContaining("frame-ancestors 'none'")]);
    expect([name, response.headers.get("x-frame-options")]).toEqual([name, "DENY"]);
  }
  expect(responses.top.headers.get("content-type")).toStartWith("text/html");
  expect(responses.svg.status).toBe(200);
  expect(responses.svg.headers.get("content-security-policy")).toContain("sandbox");

  writeFileSync(app.config.settingsFile, "{");
  const failed = await get("/api/bots");
  expect(failed.status).toBe(500);
  expect(failed.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
});

test("処理が投げても、理由の入った 500 を返す", async () => {
  writeFileSync(app.config.settingsFile, "{");
  const response = await get("/api/bots");
  expect(response.status).toBe(500);
  expect(((await response.json()) as { error: string }).error).toContain("config.json");
});

test("前の版の設定キーと環境変数があっても起動でき、外の Host と Origin は通さない", async () => {
  const old = { siteOrigin: "https://cos.example.com", apiHost: "cos-api.example.com", accessTeam: "team", apiAccessAud: "aud", tunnelId: "t-1", drainAfterMinutes: 5 };
  writeFileSync(join(home, "config.json"), JSON.stringify({ service: old }));
  const env = { COS_PUBLIC_HOSTS: old.apiHost, COS_ALLOWED_ORIGINS: `${old.siteOrigin},http://127.0.0.1.example.com:80,http://127.0.0.1:5174` };
  const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    app = new App(loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), agentsRoot: ROOT }));
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  fetch = createFetch(app, join(home, "web"));
  const from = async (origin: string) => (await get("/api/state", { origin })).status;
  expect((await get("/api/state")).status).toBe(200);
  expect((await get("/api/state", { host: old.apiHost })).status).toBe(403);
  expect(await from(old.siteOrigin)).toBe(403);
  expect(await from("http://127.0.0.1.example.com:80")).toBe(403);
  expect(await from("http://127.0.0.1:5174")).toBe(200);
});

async function stream(id: string, lastEventId?: string): Promise<string> {
  const response = await get(`/api/conversations/${id}/events?after=0`, lastEventId === undefined ? {} : { "last-event-id": lastEventId });
  const reader = response.body!.getReader();
  let text = "";
  for (;;) {
    const next = await Promise.race([reader.read(), Bun.sleep(30).then(() => undefined)]);
    if (!next || next.done) break;
    text += new TextDecoder().decode(next.value);
  }
  await reader.cancel();
  return text;
}
const sent = (text: string) => [...text.matchAll(/^data: \{"kind":"text","text":"([^"]+)"/gm)].map((match) => match[1]);

test("切れた後のつなぎ直しは、続きだけを流し、控えが入れ替わっていれば始めから流し直す", async () => {
  const { id } = app.conversations.create();
  const log = app.conversations.log(id);
  log.append({ kind: "text", text: "一" }, "2026-12-28T00:00:01.000Z");
  log.append({ kind: "text", text: "二" }, "2026-12-28T00:00:02.000Z");

  const first = await stream(id);
  expect(first).toContain("event: reset");
  expect(first).toContain("id: 2:2026-12-28T00:00:02.000Z");

  const resumed = await stream(id, "1:2026-12-28T00:00:01.000Z");
  expect(resumed).not.toContain("event: reset");
  expect(sent(resumed)).toEqual(["二"]);

  // 同じ番号が、別の出来事を指す。
  const replaced = await stream(id, "2:2026-12-28T09:00:00.000Z");
  expect(replaced).toContain("event: reset");
  expect(sent(replaced)).toEqual(["一", "二"]);

  // 画面のほうが先まで持っている（控えが欠けた）。
  const ahead = await stream(id, "5:2026-12-28T00:00:05.000Z");
  expect(ahead).toContain("event: reset");
  expect(sent(ahead)).toEqual(["一", "二"]);
});
