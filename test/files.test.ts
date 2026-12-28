import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { createFetch } from "../src/server/http.ts";
import { MAX_WORK_IMAGE_BYTES, workImage } from "../src/server/workimage.ts";
import { relay } from "../src/site/lib/relay.ts";

const root = mkdtempSync(join(tmpdir(), "cos-files-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const space = join(root, "space");
const work = join(space, "work");
const dir = join(work, "implementer", "b-1");
const outside = join(root, "outside");
mkdirSync(dir, { recursive: true });
mkdirSync(outside);
mkdirSync(`${work}-other`);

const PNG = Buffer.from("\x89PNG\r\n\x1a\nsample\x00\xff", "latin1");
const SVG = '<?xml version="1.0"?>\n<!-- c -->\n<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
const put = (path: string, body: string | Buffer) => {
  writeFileSync(path, body);
  return path;
};

describe("作業の置き場の画像", () => {
  test.each([
    ["a.png", PNG, "image/png"],
    ["a.jpg", Buffer.from("\xff\xd8\xff\xe0", "latin1"), "image/jpeg"],
    ["a.JPEG", Buffer.from("\xff\xd8\xff\xe0", "latin1"), "image/jpeg"],
    ["a.gif", Buffer.from("GIF89a..."), "image/gif"],
    ["a.webp", Buffer.from("RIFF0000WEBPVP8 "), "image/webp"],
    ["a.svg", Buffer.from(SVG), "image/svg+xml"],
  ] as const)("%s を読める", (name, bytes, type) => {
    expect(workImage(work, put(join(dir, name), bytes))).toEqual({ bytes, type });
  });

  test("置き場の中を指すリンクは読める", () => {
    put(join(dir, "real.png"), PNG);
    symlinkSync(join(dir, "real.png"), join(dir, "inner-link.png"));
    expect(workImage(work, join(dir, "inner-link.png"))?.type).toBe("image/png");
  });

  test("置き場の外は、書き方を変えても読まない", () => {
    put(join(outside, "secret.png"), PNG);
    put(join(space, "beside.png"), PNG);
    put(join(`${work}-other`, "near.png"), PNG);
    symlinkSync(join(outside, "secret.png"), join(dir, "file-link.png"));
    symlinkSync(outside, join(dir, "dir-link"));
    for (const path of [
      join(outside, "secret.png"),
      join(space, "beside.png"),
      join(`${work}-other`, "near.png"),
      `${dir}/../../../../outside/secret.png`,
      `${work}/../beside.png`,
      join(dir, "file-link.png"),
      join(dir, "dir-link", "secret.png"),
      `${dir}/dir-link/../space/beside.png`,
    ]) {
      expect([path, workImage(work, path)]).toEqual([path, undefined]);
    }
  });

  test("画像でない物は読まない", () => {
    put(join(dir, "text.txt"), PNG);
    put(join(dir, "fake.png"), "secret");
    put(join(dir, "fake.svg"), "<html><svg></svg></html>");
    put(join(dir, "open.svg"), "<!-- <svg>");
    put(join(dir, "huge.png"), Buffer.concat([PNG, Buffer.alloc(MAX_WORK_IMAGE_BYTES)]));
    symlinkSync(join(dir, "text.txt"), join(dir, "renamed.png"));
    mkdirSync(join(dir, "folder.png"));
    for (const name of ["text.txt", "fake.png", "fake.svg", "open.svg", "huge.png", "renamed.png", "folder.png", "none.png", "a\0.png"]) {
      expect([name, workImage(work, join(dir, name))]).toEqual([name, undefined]);
    }
    expect(workImage(work, "a.png")).toBeUndefined();
    expect(workImage(join(root, "nothing"), join(dir, "a.png"))).toBeUndefined();
  });
});

describe("GET /api/files", () => {
  const config = { ...loadConfig({ home: root, space, settingsFile: join(root, "config.json"), agentsRoot: join(import.meta.dir, "..") }), space, camHome: undefined, tracker: undefined, bashGuard: undefined };
  const handle = createFetch(new App(config), join(root, "web"));
  const host = `127.0.0.1:${config.port}`;
  const get = (path: string, headers: Record<string, string> = {}) => handle(new Request(`http://${host}/api/files?path=${encodeURIComponent(path)}`, { headers: { host, ...headers } }));

  test("中継を通しても、中身と守りの見出しが変わらない", async () => {
    const send = (async (target: URL, sent: RequestInit) => {
      const headers = new Headers(sent.headers);
      headers.set("host", host);
      return handle(new Request(`http://${host}${target.pathname}${target.search}`, { ...sent, headers }));
    }) as unknown as typeof fetch;
    const path = put(join(dir, "図 1.svg"), SVG);
    const response = await relay(new Request(`https://cos.example.com/api/files?path=${encodeURIComponent(path)}`), { apiOrigin: "https://cos-api.example.com", clientId: "a", clientSecret: "b" }, send);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toContain("sandbox");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(await response.text()).toBe(SVG);

    const png = await relay(new Request(`https://cos.example.com/api/files?path=${encodeURIComponent(put(join(dir, "b.png"), PNG))}`), { apiOrigin: "https://cos-api.example.com", clientId: "a", clientSecret: "b" }, send);
    expect(Buffer.from(await png.arrayBuffer())).toEqual(PNG);
  });

  test("Host と Origin の決まりは、ほかの API と同じ。断るときは理由を分けない", async () => {
    const path = put(join(dir, "c.png"), PNG);
    expect((await get(path)).status).toBe(200);
    expect((await get(path, { host: "evil.example" })).status).toBe(403);
    expect((await get(path, { origin: "https://evil.example" })).status).toBe(403);
    expect((await get(join(root, "config.json"))).status).toBe(404);
    expect((await get("")).status).toBe(404);
  });
});
