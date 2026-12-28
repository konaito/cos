import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { createFetch } from "../src/server/http.ts";
import type { AttentionState } from "../src/shared/attention.ts";

const home = mkdtempSync(join(tmpdir(), "cos-attention-api-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

const open = () => {
  const app = new App(loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), port: 4999, allowedOrigins: ["http://127.0.0.1:4999"] }));
  const fetch = createFetch(app, home);
  const call = (path: string, body?: unknown) =>
    fetch(new Request(`http://127.0.0.1:4999${path}`, { method: body === undefined ? "GET" : "POST", headers: { host: "127.0.0.1:4999", origin: "http://127.0.0.1:4999", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
  const items = async () => ((await (await call("/api/attention")).json()) as AttentionState).items;
  return { app, call, items };
};

describe("対応待ちの API", () => {
  test("返事の失敗が出て、対応済みにすると消え、立て直しても戻らない", async () => {
    const first = open();
    const { id } = first.app.conversations.create();
    first.app.conversations.log(id).append({ kind: "run_finished", status: "error", durationMs: 1 });
    const [item] = await first.items();
    expect(item).toMatchObject({ kind: "failed", conversationId: id });
    expect((await first.call("/api/attention/ack", { key: item!.key })).status).toBe(400);
    expect(await open().items()).toHaveLength(1);
    expect((await first.call("/api/attention/ack", { key: item!.key, fingerprint: item!.fingerprint })).status).toBe(200);
    expect(await open().items()).toEqual([]);
  });
});
