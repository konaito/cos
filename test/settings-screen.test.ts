import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFINED } from "../scripts/update/confine.ts";
import { App } from "../src/server/app.ts";
import { callerCheck, macos, type CallerCheck } from "../src/server/commandcaller.ts";
import { loadConfig } from "../src/server/config.ts";
import { confineProfile } from "../src/server/confine.ts";
import type { Policy } from "../src/server/access.ts";
import { denyAgentsDirWrites, isProtected, settingsBackupDir } from "../src/server/guard.ts";
import { createFetch } from "../src/server/http.ts";
import { parseSettings, SETTING_KEYS } from "../src/server/settings.ts";
import { CONFIG_KEYS } from "../src/server/settingsguard.ts";
import { EDITABLE_KEYS, VIEWED_KEYS } from "../src/server/settingsscreen.ts";
import type { SettingsView } from "../src/shared/settings.ts";
import { ROOT } from "./support.ts";

const SECRET = "tok-marker-7f3a";
const PORT = 4599;
const ORIGIN = `http://127.0.0.1:${PORT}`;

const WRITTEN = {
  github: { owner: "alice", privatePatterns: ["[\\w.+-]+@example\\.com"] },
  projectsDir: "~/projects",
  bots: { progress: { access: "read", scripts: ["~/bin/report"], notes: "事情" } },
  service: { notify: ["~/bin/tell", SECRET], drainAfterMinutes: 5, tunnelId: `${SECRET}-tunnel` },
};
const ORIGINAL = `{"github":${JSON.stringify(WRITTEN.github)},\n    "projectsDir": "~/projects", "bots": ${JSON.stringify(WRITTEN.bots)}, "service": ${JSON.stringify(WRITTEN.service)}}`;

let home: string;
let file: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "cos-settings-")));
  file = join(home, "config.json");
  writeFileSync(file, ORIGINAL);
  chmodSync(file, 0o600);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const configFor = (port: number) => loadConfig({ home, space: join(home, "space"), settingsFile: file, agentsRoot: ROOT, port, allowedOrigins: [`http://127.0.0.1:${port}`] });
const backupDir = () => settingsBackupDir(home);
const backups = () => (existsSync(backupDir()) ? readdirSync(backupDir()) : []);
const untouched = (before = ORIGINAL) => {
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(backups()).toEqual([]);
};

// 呼び出し元の確かめを通る要求。ここで断られる物は、口の中身が断っている。
function screen(commandCaller: CallerCheck = async () => undefined) {
  const fetch = createFetch(new App(configFor(PORT), commandCaller), join(home, "web"));
  const send = async (method: string, body?: unknown, headers: Record<string, string | undefined> = {}) => {
    const all = { host: `127.0.0.1:${PORT}`, origin: method === "GET" ? undefined : ORIGIN, "sec-fetch-site": "same-origin", "content-type": method === "GET" ? undefined : "application/json", ...headers };
    const sent = Object.fromEntries(Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const response = await fetch(new Request(`${ORIGIN}/api/settings`, { method, headers: sent, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) }));
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, json: JSON.parse(text) as SettingsView & { error?: string } };
  };
  return { get: (headers?: Record<string, string | undefined>) => send("GET", undefined, headers), save: (body: unknown, headers?: Record<string, string | undefined>) => send("POST", body, headers) };
}

describe("見る", () => {
  test("書いたままの値を出し、知らせのコマンドは有無だけを出す", async () => {
    const got = await screen().get();
    expect(got.status).toBe(200);
    const row = (key: string) => got.json.rows.find((candidate) => candidate.key === key)?.value;
    expect(row("projectsDir")).toEqual(["~/projects"]);
    expect(row("github.privatePatterns")).toEqual(WRITTEN.github.privatePatterns);
    expect(row("service.notify")).toEqual(["設定済み"]);
    expect(got.json.bots.find((bot) => bot.name === "progress")).toMatchObject({ access: "write", fenced: false, configured: "read", scripts: ["~/bin/report"], notes: "事情" });
    expect(got.text).not.toContain(SECRET);
  });

  test("読めないファイルは理由だけを返し、中身を応答にもログにも出さない", async () => {
    const logs = [spyOn(console, "log"), spyOn(console, "error"), spyOn(console, "warn")];
    const made = screen();
    for (const broken of [`{"service": {"notify": [${SECRET}`, `{"service": {"notify": "${SECRET}"}}`, `{"serivce": "${SECRET}"}`]) {
      writeFileSync(file, broken);
      for (const got of [await made.get(), await made.save({ maxBots: 5 })]) {
        expect(got.status).toBe(409);
        expect(got.text).not.toContain(SECRET);
      }
      untouched(broken);
    }
    expect(JSON.stringify(logs.flatMap((log) => log.mock.calls))).not.toContain(SECRET);
    for (const log of logs) log.mockRestore();
  });

  test("schema の項目は、変えられるか見るだけかのどちらかに入り、権限の項目は変えられない", () => {
    expect<string[]>([...EDITABLE_KEYS, ...VIEWED_KEYS].toSorted()).toEqual(SETTING_KEYS.toSorted());
    expect(EDITABLE_KEYS.filter((key) => (CONFIG_KEYS as string[]).includes(key))).toEqual([]);
    expect([...EDITABLE_KEYS]).toEqual(["maxBots"]);
  });
});

describe("保存する", () => {
  test.each([1, 100, 2.5, "3"])("同時に動く bot の数に %p を入れると、入れられる範囲を日本語で返す", async (maxBots) => {
    const got = await screen().save({ maxBots });
    expect(got.status).toBe(400);
    expect(got.json.error).toBe("保存できない値です。maxBots: 同時に動く bot の数は2〜64の整数で入れてください。");
    untouched();
  });

  test("該当のキーだけを直し、手で書いた形と前の版と権限のモードを残す", async () => {
    const got = await screen().save({ maxBots: 5 });
    expect(got.status).toBe(200);
    expect(got.text).not.toContain(SECRET);
    expect(got.json.maxBots).toMatchObject({ file: 5, running: null });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...WRITTEN, maxBots: 5 });
    expect(backups()).toHaveLength(1);
    expect(readFileSync(join(backupDir(), backups()[0]!), "utf8")).toBe(ORIGINAL);
    for (const path of [file, join(backupDir(), backups()[0]!)]) expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("null はキーを消し、変わらない値は書き直さない", async () => {
    const made = screen();
    expect((await made.save({ maxBots: null })).status).toBe(200);
    untouched();
    await made.save({ maxBots: 5 });
    await made.save({ maxBots: null });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(WRITTEN);
  });

  test("リンクの設定ファイルは、リンクを残して先を書き換える", async () => {
    mkdirSync(join(home, "dotfiles"));
    const real = join(home, "dotfiles", "config.json");
    writeFileSync(real, ORIGINAL);
    rmSync(file);
    symlinkSync(real, file);
    expect((await screen().save({ maxBots: 3 })).status).toBe(200);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, "utf8")).maxBots).toBe(3);
    expect(readdirSync(join(home, "dotfiles"))).toEqual(["config.json"]);
    expect(backups()).toHaveLength(1);
  });

  test.skipIf(process.platform !== "darwin" || process.env[CONFINED] !== undefined)("前の版は、設定と同じく柵の bot に開かせない", async () => {
    await screen().save({ maxBots: 5 });
    const backup = join(backupDir(), backups()[0]!);
    const places = { agentsRoot: ROOT, home, space: join(home, "space"), settingsFile: file };
    expect(isProtected(backup, places)).toBe(true);
    const read = Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", confineProfile(places), "/bin/cat", backup], { stdout: "pipe", stderr: "ignore" });
    expect(read.exitCode).not.toBe(0);
    expect(read.stdout.toString()).toBe("");
  });

  // rename の直前で止めて、実際に使われた下書きの名前で確かめる。
  async function atRename(check: (draft: string, target: string) => void | Promise<void>) {
    const rename = fs.renameSync;
    let seen: [string, string] | undefined;
    const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      seen = [String(from), String(to)];
    });
    try {
      expect((await screen().save({ maxBots: 5 })).status).toBe(200);
      expect(seen).toBeDefined();
      await check(...seen!);
    } finally {
      spy.mockRestore();
    }
    rename(...seen!);
  }

  function linked() {
    mkdirSync(join(home, "dotfiles"));
    const real = join(home, "dotfiles", "settings.json");
    writeFileSync(real, ORIGINAL);
    rmSync(file);
    symlinkSync(real, file);
  }

  const places = () => ({ agentsRoot: ROOT, home, space: join(home, "space"), settingsFile: file });

  for (const [kind, arrange] of [["普通の設定ファイル", () => {}], ["リンクの設定ファイル", linked]] as const) {
    test(`${kind}の下書きは、柵の bot が Write、Edit、Bash で指せない`, async () => {
      arrange();
      await atRename(async (draft, target) => {
        const hook = denyAgentsDirWrites({ of: () => ({ access: "fenced", fenced: true }) } as unknown as Policy, places());
        const call = async (tool_name: string, tool_input: Record<string, unknown>) =>
          JSON.stringify(await hook({ hook_event_name: "PreToolUse", tool_name, tool_input, cwd: join(home, "space") } as never, undefined, { signal: new AbortController().signal }));
        for (const path of [draft, `${target}.tmp-1-1`, `${target}.TMP-1-1`]) {
          expect(isProtected(path, places()), path).toBe(true);
          for (const tool of ["Write", "Edit"]) expect(await call(tool, { file_path: path }), `${tool} ${path}`).toContain("deny");
          expect(await call("Bash", { command: `echo x > ${path}` }), path).toContain("deny");
        }
      });
      expect(JSON.parse(readFileSync(file, "utf8")).maxBots).toBe(5);
    });

    test.skipIf(process.platform !== "darwin" || process.env[CONFINED] !== undefined)(`${kind}の下書きは、包みの中から作ることも書き換えることもできない`, async () => {
      arrange();
      await atRename((draft, target) => {
        const written = readFileSync(draft, "utf8");
        const made = [`${target}.tmp-1-1`, `${target}.TMP-2-2`];
        for (const path of [draft, ...made]) {
          const run = Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", confineProfile(places()), "/bin/sh", "-c", 'echo x >> "$0"', path], { stdout: "ignore", stderr: "ignore" });
          expect(run.exitCode, path).not.toBe(0);
        }
        expect(readFileSync(draft, "utf8")).toBe(written);
        for (const path of made) expect(existsSync(path), path).toBe(false);
      });
    });
  }

  test("ファイルが無ければ作る", async () => {
    rmSync(file);
    expect((await screen().save({ maxBots: 3 })).status).toBe(200);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ maxBots: 3 });
    expect(backups()).toEqual([]);
  });

  test("おかしい値は保存しない", async () => {
    const made = screen();
    for (const maxBots of [1, 65, 2.5, "5", true, [5], {}]) {
      expect((await made.save({ maxBots })).status, JSON.stringify(maxBots)).toBe(400);
    }
    for (const body of ["{", "[]", "null", "5", "{}"]) expect((await made.save(body)).status, body).toBe(400);
    untouched();
  });

  test("変えられないキーが混ざった要求は、まとめて断る", async () => {
    const made = screen();
    const others = [...VIEWED_KEYS.map((key) => `{"maxBots":5,"${key}":{}}`), '{"bots":{"progress":{"access":"write"}}}', '{"maxBots":5,"__proto__":{"bashGuard":"/x"}}', '{"maxBots":5,"permissions":{}}'];
    for (const body of others) expect((await made.save(body)).status, body).toBe(400);
    untouched();
  });
});

describe("呼び出し元", () => {
  test("ほかの Origin、ほかのサイト、見出しの無い要求は、読むことも保存もできない", async () => {
    const made = screen();
    for (const headers of [{ "sec-fetch-site": undefined }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "none" }, { host: `evil.example:${PORT}` }]) {
      expect((await made.get(headers)).status, JSON.stringify(headers)).toBe(403);
      expect((await made.save({ maxBots: 5 }, headers)).status, JSON.stringify(headers)).toBe(403);
    }
    for (const origin of [undefined, "http://evil.example", `http://localhost:${PORT}`, "null"]) expect((await made.save({ maxBots: 5 }, { origin })).status, String(origin)).toBe(403);
    expect((await made.save({ maxBots: 5 }, { "content-type": "text/plain" })).status).toBe(415);
    untouched();
  });

  test("画面も API も、枠に埋め込めない", async () => {
    const app = new App(configFor(PORT), async () => undefined);
    mkdirSync(join(home, "web"));
    writeFileSync(join(home, "web", "index.html"), "<html></html>");
    const fetch = createFetch(app, join(home, "web"));
    for (const path of ["/settings", "/api/settings"]) {
      const response = await fetch(new Request(`${ORIGIN}${path}`, { headers: { host: `127.0.0.1:${PORT}` } }));
      expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
    }
  });

  test.skipIf(process.platform !== "darwin")("見出しを偽装した curl は、サーバーの子でも、切り離したプロセスでも断る", async () => {
    // 本番と同じく、サーバーの子孫かどうかまで macOS に聞く。
    const port = await freePort();
    const app = new App(configFor(port), callerCheck(port));
    const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: createFetch(app, join(home, "web")) });
    const origin = `http://127.0.0.1:${port}`;
    const forged = (method: string, out: string) => [
      "/usr/bin/curl", "-s", "-o", out, "-w", "%{http_code}", "-X", method, "-H", `Origin: ${origin}`, "-H", "Sec-Fetch-Site: same-origin", "-H", "User-Agent: Mozilla/5.0",
      ...(method === "POST" ? ["-H", "content-type: application/json", "-d", '{"maxBots":5}'] : []),
      `${origin}/api/settings`,
    ];
    try {
      for (const method of ["GET", "POST"]) {
        const child = Bun.spawn(forged(method, join(home, `child-${method}`)), { stdout: "pipe" });
        expect(await new Response(child.stdout).text()).toBe("403");
        expect(readFileSync(join(home, `child-${method}`), "utf8")).toContain("bot");

        const out = join(home, `detached-${method}`);
        const code = `${out}.code`;
        const command = forged(method, out).map((word) => `'${word}'`).join(" ");
        // シェルをすぐに終わらせて、curl の親を launchd にする。
        await Bun.spawn(["/bin/sh", "-c", `(sleep 0.3; ${command} > '${code}') > /dev/null 2>&1 &`]).exited;
        for (let i = 0; i < 100 && !(await Bun.file(code).exists() && (await Bun.file(code).text()) !== ""); i++) await Bun.sleep(100);
        expect(await Bun.file(code).text()).toBe("403");
        expect(readFileSync(out, "utf8")).toContain("ブラウザ");
      }
      untouched();
    } finally {
      server.stop(true);
    }
  }, 30_000);

  // 本物の agent-browser と Chrome を起こすので、指定したときだけ流す（COS_TEST_BROWSER=1）。
  test.skipIf(!process.env.COS_TEST_BROWSER)("agent-browser の画面から同じ Origin で叩いても、自動操作中として断る", async () => {
    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    const app = new App(configFor(port), callerCheck(port, undefined, macos, -1));
    const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: createFetch(app, join(home, "web")) });
    const session = `cos-settings-${port}`;
    const browser = async (...args: string[]) => {
      const child = Bun.spawn(["agent-browser", "--session", session, ...args], { stdout: "pipe", stderr: "pipe" });
      return (await new Response(child.stdout).text()) + (await new Response(child.stderr).text());
    };
    try {
      await browser("open", `${origin}/api/state`);
      for (const init of ["{}", `{method:"POST",headers:{"content-type":"application/json"},body:'{"maxBots":5}'}`]) {
        const out = await browser("eval", `fetch("/api/settings",${init}).then(async r=>r.status+" "+await r.text())`);
        expect(out).toContain("403");
        expect(out).toContain("自動操作");
      }
      untouched();
    } finally {
      await browser("close");
      server.stop(true);
    }
  }, 60_000);
});

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  return port;
}

describe("設定ファイルの誤り", () => {
  test.each([
    [{ serivce: {} }, "全体: 知らないキーがあります（serivce）"],
    [{ bots: { a: { access: "all" } } }, "bots.a.access: 指定できる値は none、read、write、fenced です"],
    [{ service: { label: "A B" } }, "service.label: 書き方が違います"],
    [{ service: { notify: [] } }, "service.notify: 1件以上にしてください"],
    [{ projectsDir: "" }, "projectsDir: 空にはできません"],
    [{ projectsDir: 1 }, "projectsDir: 値の型が違います"],
    [{ github: { privatePatterns: ["missing("] } }, "github.privatePatterns.0: 正規表現の書き方が違います"],
  ])("%j は、理由を日本語で返す", (raw, reason) => {
    expect(() => parseSettings(raw)).toThrow(reason);
  });
});
