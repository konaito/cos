// bot が動いている最中の更新を、本物のサーバーと更新役で、最初から最後まで通す。差し替えるのは launchd と claude だけ。
import { afterEach, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tick, type Launcher, type Updater } from "../scripts/update/updater.ts";
import { readJson, statusFile } from "../src/server/updatefiles.ts";
import type { ConversationSummary, LogEvent, ServerState, UpdateState } from "../src/shared/protocol.ts";
import { ROOT } from "./support.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const run = (cwd: string, ...cmd: string[]) => {
  const result = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
};

const commit = (dir: string) => {
  run(dir, "git", "add", "-A");
  run(dir, "git", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "change");
  return run(dir, "git", "rev-parse", "HEAD");
};

async function until(what: string, ms: number, check: () => unknown): Promise<number> {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (await check()) return Date.now() - started;
    await Bun.sleep(100);
  }
  throw new Error(`${ms / 1000}秒待っても起きない: ${what}`);
}

async function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cos-live-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const [origin, repo, home, fake] = [join(root, "origin"), join(root, "repo"), join(root, "home"), join(root, "fake")];
  for (const dir of [origin, home, fake]) mkdirSync(dir);
  // 依存は、置き場の上の階層から見つける。
  symlinkSync(join(ROOT, "node_modules"), join(root, "node_modules"));
  for (const path of ["src/server", "src/shared", ".claude/agents"]) cpSync(join(ROOT, path), join(origin, path), { recursive: true });
  rmSync(join(origin, ".claude/agents/local"), { recursive: true, force: true });
  mkdirSync(join(origin, "test"));
  writeFileSync(join(origin, ".gitignore"), "node_modules\ndist/\n");
  writeFileSync(join(origin, "package.json"), JSON.stringify({ name: "live", type: "module", scripts: { typecheck: "bun -e 0", build: "bun build.ts" } }));
  writeFileSync(join(origin, "build.ts"), 'import { mkdirSync, writeFileSync } from "node:fs";\nmkdirSync("dist/web", { recursive: true });\nwriteFileSync("dist/web/index.html", "page");\n');
  writeFileSync(join(origin, "test/ok.test.ts"), 'import { expect, test } from "bun:test";\ntest("ok", () => expect(1).toBe(1));\n');
  writeFileSync(join(origin, "README.md"), "one\n");
  run(origin, "git", "init", "-q", "-b", "main");
  commit(origin);
  run(root, "git", "clone", "-q", origin, repo);
  run(repo, process.execPath, "build.ts");
  const claude = join(root, "claude");
  writeFileSync(claude, `#!/bin/sh\nexec ${process.execPath} ${join(ROOT, "test/fake-claude.ts")} "$@"\n`);
  chmodSync(claude, 0o755);
  writeFileSync(join(home, "config.json"), "{}");

  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  const { CAM_HOME: _cam, COS_PROFILE: _profile, ...rest } = process.env;
  const env = { ...rest, COS_HOME: home, COS_CONFIG: join(home, "config.json"), COS_PORT: String(port), COS_CLAUDE: claude, CLAUDE_CONFIG_DIR: join(root, "claude-config"), FAKE_CLAUDE_DIR: fake };
  let child: Bun.Subprocess | undefined;
  const stop = async () => {
    child?.kill("SIGTERM");
    await child?.exited;
  };
  cleanups.push(stop);
  const launcher: Launcher = {
    installed: () => true,
    pid: () => (child && child.exitCode === null && child.signalCode === null ? child.pid : undefined),
    restart: async () => {
      await stop();
      child = Bun.spawn([process.execPath, "run", "src/server/index.ts"], { cwd: repo, env, stdout: "ignore", stderr: "inherit" });
    },
  };
  await launcher.restart();

  const base = `http://127.0.0.1:${port}`;
  const post = async <T>(path: string, body: object) => (await (await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(body) })).json()) as T;
  await until("サーバーの起動", 10_000, () => fetch(`${base}/api/state`).then((response) => response.ok, () => false));
  const options: Updater = { repo, home, port, launcher, log: () => {}, notify: async () => {}, command: (sha) => sha, confine: (cmd) => cmd, idleWaitMs: 0, stableMs: 1000 };
  const events = async (id: string) => (await (await fetch(`${base}/api/conversations/${id}/log?after=0`)).json()) as LogEvent[];
  const holding = () => fetch(`${base}/api/state`).then(async (response) => ((await response.json()) as ServerState).update?.holding === true, () => false);
  const lines = (file: string) => (existsSync(join(fake, file)) ? readFileSync(join(fake, file), "utf8").trim().split("\n") : []);
  return { origin, repo, home, fake, options, post, events, holding, lines, status: () => readJson<UpdateState>(statusFile(home)) };
}

test(
  "bot が動き続けている間に更新が来ても、持ち主の文に答え、bot は同じセッションの続きから終わって報告する",
  async () => {
    const w = await world();
    const { id } = await w.post<ConversationSummary>("/api/conversations", {});
    await w.post(`/api/conversations/${id}/messages`, { text: "頼む", messageId: "m-1" });
    const prompts = () => w.lines("prompts").map((line) => JSON.parse(line) as { agent: string; session: string; text: string });
    const session = () => prompts().find(({ agent }) => agent === "researcher")!.session;
    await until("bot の3歩", 15_000, () => prompts().some(({ agent }) => agent === "researcher") && w.lines(`${session()}.steps`).length >= 3);

    writeFileSync(join(w.origin, "README.md"), "two\n");
    const next = commit(w.origin);
    let ticking = true;
    const ticks = (async () => {
      while (ticking) {
        await tick(w.options);
        await Bun.sleep(200);
      }
    })();
    cleanups.push(() => ((ticking = false), ticks));
    await until("新しい依頼の開始を止める", 20_000, w.holding);
    await w.post(`/api/conversations/${id}/messages`, { text: "聞こえる？", messageId: "m-2" });
    const waited = await until("持ち主の文への答え", 30_000, async () => (await w.events(id).catch(() => [])).some((event) => event.kind === "text" && event.text.includes("答え: ") && event.text.endsWith("聞こえる？")));
    expect(waited).toBeLessThan(30_000);
    await until("更新の終わり", 5000, () => w.status()?.phase === "current");
    expect(w.status()).toMatchObject({ applied: { version: next } });

    const before = w.lines(`${session()}.steps`).length;
    await until("bot の続き", 10_000, () => w.lines(`${session()}.steps`).length > before);
    writeFileSync(join(w.fake, "finish"), "");
    await until("報告が会話に届く", 15_000, async () => (await w.events(id)).some((event) => event.kind === "text" && event.jobId === undefined && event.text.includes("終わり ")));

    const workers = prompts().filter(({ agent }) => agent === "researcher");
    expect(new Set(workers.map((prompt) => prompt.session)).size).toBe(1);
    expect(workers).toHaveLength(2);
    expect(new Set(w.lines(`${session()}.steps`)).size).toBe(2);
    const log = await w.events(id);
    expect(log.filter((event) => event.kind === "job_finished").map((event) => event.status)).toEqual(["done"]);
    expect(log.filter((event) => event.kind === "user").map((event) => event.text)).toEqual(["頼む", "聞こえる？"]);
  },
  120_000,
);
