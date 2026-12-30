// 更新役を、作り物の origin と小さなサーバーで通す。git と依存の導入は本物。launchd だけを差し替える。
import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { tick, type Launcher, type Updater } from "../scripts/update/updater.ts";
import { approvalFile, readJson, statusFile, updateDir, writeJson } from "../src/server/updatefiles.ts";
import type { UpdateState } from "../src/shared/protocol.ts";
import { ROOT } from "./support.ts";

const TIMEOUT = 60_000;
const SKILL = ".claude/skills/verify-cos/SKILL.md";
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const SERVER = `
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { boot } from "../shared/views.ts";
import { Gate } from "./gate.ts";
import { headOf } from "./version.ts";
boot();
const root = join(import.meta.dir, "../..");
const home = process.env.COS_HOME!;
const port = Number(process.env.COS_PORT);
const version = headOf(root);
const gate = new Gate(home);
const report = () => gate.report(port, version, () => existsSync(join(home, "busy")));
Bun.serve({ hostname: "127.0.0.1", port, fetch: (request) => new URL(request.url).pathname === "/api/state" ? Response.json({ version }) : new Response(readFileSync(join(root, "dist/web/index.html"))) });
report();
setInterval(report, 50);
`;

const run = (cwd: string, ...cmd: string[]) => {
  const result = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
};

function write(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

const commit = (dir: string, files: Record<string, string>) => {
  write(dir, files);
  run(dir, "git", "add", "-A");
  run(dir, "git", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "change");
  return run(dir, "git", "rev-parse", "HEAD");
};

async function world() {
  const root = mkdtempSync(join(tmpdir(), "cos-update-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const [origin, repo, home] = [join(root, "origin"), join(root, "repo"), join(root, "home")];
  mkdirSync(join(origin, "src/server"), { recursive: true });
  run(origin, "git", "init", "-q", "-b", "main");
  for (const name of ["gate.ts", "updatefiles.ts", "version.ts"]) copyFileSync(join(ROOT, "src/server", name), join(origin, "src/server", name));
  const first = commit(origin, {
    ".gitignore": "node_modules/\ndist/\n.claude/agents/local/\n",
    "package.json": JSON.stringify({ name: "toy", type: "module", scripts: { typecheck: "bun -e 0", build: "bun build.ts" } }),
    "build.ts": 'import { mkdirSync, readFileSync, writeFileSync } from "node:fs";\nmkdirSync("dist/web", { recursive: true });\nwriteFileSync("dist/web/index.html", readFileSync("src/web/page.html"));\n',
    "src/web/page.html": "one",
    "src/shared/views.ts": "export function boot() {}\n",
    "src/server/index.ts": SERVER,
    "test/toy.test.ts": 'import { expect, test } from "bun:test";\ntest("ok", () => expect(1).toBe(1));\n',
  });
  run(root, "git", "clone", "-q", origin, repo);
  run(repo, process.execPath, "build.ts");

  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);

  let child: Bun.Subprocess | undefined;
  const stop = () => child?.kill("SIGKILL");
  cleanups.push(stop);
  let restarts = 0;
  const launcher: Launcher = {
    installed: () => true,
    pid: () => (child && child.exitCode === null && child.signalCode === null ? child.pid : undefined),
    restart: async () => {
      restarts++;
      stop();
      await child?.exited;
      child = Bun.spawn([process.execPath, "run", "src/server/index.ts"], { cwd: repo, env: { ...process.env, COS_HOME: home, COS_PORT: String(port) }, stdout: "ignore", stderr: "ignore" });
    },
  };
  await launcher.restart();
  restarts = 0;

  const notices: string[] = [];
  const options: Updater = {
    repo,
    home,
    port,
    launcher,
    log: () => {},
    notify: async (text) => void notices.push(text),
    command: (sha) => `approve ${sha}`,
    confine: (cmd) => cmd,
    idleWaitMs: 60_000,
    ackMs: 1500,
    healthTimeoutMs: 4000,
    stableMs: 200,
  };
  const served = async () => (await (await fetch(`http://127.0.0.1:${port}/api/state`)).json()) as { version: string };
  for (let i = 0; i < 100 && !(await served().catch(() => undefined)); i++) await Bun.sleep(50);
  await Bun.sleep(100);

  return {
    origin,
    repo,
    home,
    first,
    options,
    launcher,
    notices,
    restarts: () => restarts,
    served,
    status: () => readJson<UpdateState>(statusFile(home))!,
    head: () => run(repo, "git", "rev-parse", "HEAD"),
    page: () => readFileSync(join(repo, "dist/web/index.html"), "utf8"),
    held: () => existsSync(join(updateDir(home), "control.json")),
  };
}

describe("更新役", () => {
  test(
    "main が進んだら早送りし、ビルドした画面に入れ替えて、起こし直す",
    async () => {
      const w = await world();
      const next = commit(w.origin, { "src/web/page.html": "two" });
      await tick(w.options);
      expect(w.status()).toMatchObject({ phase: "current", applied: { version: next } });
      expect([w.head(), w.page(), (await w.served()).version]).toEqual([next, "two", next]);
      expect([w.restarts(), w.held()]).toEqual([1, false]);
    },
    TIMEOUT,
  );

  test(
    "未コミットの変更と、main でないブランチでは、何も変えずに見送る。無視しているファイルは数えない",
    async () => {
      const w = await world();
      const next = commit(w.origin, { "src/web/page.html": "two" });
      writeFileSync(join(w.repo, "src/web/page.html"), "mine");
      await tick(w.options);
      expect(w.status()).toMatchObject({ phase: "skipped", reason: expect.stringContaining("未コミット") });
      expect([w.head(), readFileSync(join(w.repo, "src/web/page.html"), "utf8")]).toEqual([w.first, "mine"]);

      run(w.repo, "git", "checkout", "-q", "--", ".");
      run(w.repo, "git", "checkout", "-q", "-b", "work");
      await tick(w.options);
      expect(w.status()).toMatchObject({ phase: "skipped", reason: expect.stringContaining("work") });
      expect(w.restarts()).toBe(0);

      run(w.repo, "git", "checkout", "-q", "main");
      write(w.repo, { ".claude/agents/local/mine.md": "x" });
      await tick(w.options);
      expect(w.head()).toBe(next);
    },
    TIMEOUT,
  );

  test(
    "試験が通らない版は反映せず、すぐには試し直さない",
    async () => {
      const w = await world();
      commit(w.origin, { "test/toy.test.ts": 'import { expect, test } from "bun:test";\ntest("ng", () => expect(1).toBe(2));\n' });
      await tick(w.options);
      expect(w.status()).toMatchObject({ phase: "failed", reason: "bun test が失敗しました" });
      await tick(w.options);
      expect([w.head(), w.page(), w.restarts()]).toEqual([w.first, "one", 0]);
    },
    TIMEOUT,
  );

  test(
    "起動できない版は、前の版と画面に戻して知らせ、繰り返さない",
    async () => {
      const w = await world();
      const bad = commit(w.origin, { "src/shared/views.ts": 'export function boot() { throw new Error("x"); }\n', "src/web/page.html": "two" });
      await tick(w.options);
      expect(w.status()).toMatchObject({ phase: "rolled_back", target: bad, command: `approve ${bad}` });
      expect([w.head(), w.page(), (await w.served()).version]).toEqual([w.first, "one", w.first]);
      expect(w.notices).toHaveLength(1);
      await tick(w.options);
      expect([w.head(), w.restarts(), w.status().phase, w.held()]).toEqual([w.first, 2, "rolled_back", false]);
    },
    TIMEOUT,
  );

  test(
    "忙しい間は待ち、空いたら反映する",
    async () => {
      const w = await world();
      const next = commit(w.origin, { "src/web/page.html": "two" });
      writeFileSync(join(w.home, "busy"), "");
      await tick(w.options);
      expect([w.status().phase, w.restarts()]).toEqual(["waiting", 0]);
      rmSync(join(w.home, "busy"));
      await tick(w.options);
      expect([w.head(), w.held()]).toEqual([next, false]);
    },
    TIMEOUT,
  );

  test(
    "空かないまま時間が過ぎたら、動いている仕事を止めさせて反映する。止まり切らなければ後回しを解いて、後でやり直す",
    async () => {
      const w = await world();
      const next = commit(w.origin, { "src/web/page.html": "two" });
      writeFileSync(join(w.home, "busy"), "");
      const pressed = { ...w.options, idleWaitMs: 0, pauseMs: 500 };
      await tick(pressed);
      expect([w.status().phase, w.head(), w.held(), w.restarts()]).toEqual(["waiting", w.first, false, 0]);
      const ticking = tick({ ...pressed, pauseMs: 5000 });
      while (readJson<{ mode: string }>(join(updateDir(w.home), "control.json"))?.mode !== "pause") await Bun.sleep(20);
      expect(w.status().phase).toBe("draining");
      rmSync(join(w.home, "busy"));
      await ticking;
      expect([w.head(), w.held(), w.restarts()]).toEqual([next, false, 1]);
    },
    TIMEOUT,
  );

  test(
    "bot の柵の外でコマンドを動かせる差分は、許すまで導入も試験もビルドも動かさない。許可は後のコミットに及ばない",
    async () => {
      const w = await world();
      const marker = join(w.home, "ran");
      const build = readFileSync(join(w.origin, "build.ts"), "utf8");
      const approved = commit(w.origin, { [SKILL]: "!`one`\n" });
      const later = commit(w.origin, { [SKILL]: "!`two`\n", "build.ts": `${build}writeFileSync(${JSON.stringify(marker)}, "x");\n` });
      await tick(w.options);
      expect(w.status()).toMatchObject({ phase: "needs_owner", target: later, command: `approve ${later}` });
      expect(w.status().reason).toEndWith(`: ${SKILL}`);
      expect([w.head(), existsSync(marker), existsSync(join(updateDir(w.home), "stage"))]).toEqual([w.first, false, false]);

      writeJson(approvalFile(w.home), { sha: approved, at: Date.now() });
      await tick(w.options);
      expect([w.head(), existsSync(marker)]).toEqual([approved, false]);
      await tick(w.options);
      expect([w.status().phase, w.head(), existsSync(marker)]).toEqual(["needs_owner", approved, false]);
    },
    TIMEOUT,
  );

  test(
    "src/server/ の変更、追加、削除だけの版は、許可なしで反映する",
    async () => {
      const w = await world();
      const added = commit(w.origin, { "src/server/extra.ts": "export const extra = 1;\n", "src/server/index.ts": `import "./extra.ts";\n${SERVER}` });
      await tick(w.options);
      expect(w.status()).toMatchObject({ phase: "current", applied: { version: added } });
      expect([w.head(), (await w.served()).version, existsSync(approvalFile(w.home))]).toEqual([added, added, false]);

      rmSync(join(w.origin, "src/server/extra.ts"));
      const deleted = commit(w.origin, { "src/server/index.ts": SERVER });
      await tick(w.options);
      expect(w.status()).toMatchObject({ phase: "current", applied: { version: deleted } });
      expect([(await w.served()).version, existsSync(join(w.repo, "src/server/extra.ts"))]).toEqual([deleted, false]);
    },
    TIMEOUT,
  );

  test(
    "test/、src/web/、src/shared/ の新しいファイルが混ざる版も、許可なしで反映する",
    async () => {
      const w = await world();
      const next = commit(w.origin, {
        "src/shared/extra.ts": "export const extra = 1;\n",
        "src/shared/views.ts": 'export { extra } from "./extra.ts";\nexport function boot() {}\n',
        "src/web/extra.css": "a { color: red }\n",
        "src/web/page.html": "two",
        "test/extra.test.ts": 'import { expect, test } from "bun:test";\nimport { extra } from "../src/shared/extra.ts";\ntest("extra", () => expect(extra).toBe(1));\n',
      });
      await tick(w.options);
      expect(w.status()).toMatchObject({ phase: "current", applied: { version: next } });
      expect([w.head(), w.page(), (await w.served()).version, existsSync(approvalFile(w.home))]).toEqual([next, "two", next, false]);

      rmSync(join(w.origin, "src/shared/extra.ts"));
      rmSync(join(w.origin, "test/extra.test.ts"));
      const deleted = commit(w.origin, { "src/shared/views.ts": "export function boot() {}\n" });
      await tick(w.options);
      expect(w.status()).toMatchObject({ phase: "current", applied: { version: deleted } });
    },
    TIMEOUT,
  );

  test(
    "定義、台本、更新の仕組み、設定、文書が混ざる版も、main に入っていれば許可なしで反映する",
    async () => {
      const w = await world();
      const next = commit(w.origin, {
        ".claude/agents/x.md": "x",
        [SKILL]: "---\nname: verify-cos\ndescription: 台本\n---\n\n確かめる\n",
        "CLAUDE.md": "x",
        "docs/new.md": "x",
        "scripts/update/x.ts": "",
        "src/web/x.css": '@plugin "./x.ts";\n',
        "tsconfig.json": "{}",
        "src/server/updatefiles.ts": `${readFileSync(join(ROOT, "src/server/updatefiles.ts"), "utf8")}// changed\n`,
      });
      await tick(w.options);
      expect(w.status()).toMatchObject({ phase: "current", applied: { version: next } });
      expect([w.head(), (await w.served()).version, existsSync(approvalFile(w.home))]).toEqual([next, next, false]);
    },
    TIMEOUT,
  );

  test(
    "起動できない src/server/ の版は、許可なしで試し、前の版に戻して知らせる",
    async () => {
      const w = await world();
      const bad = commit(w.origin, { "src/server/broken.ts": 'throw new Error("x");\n', "src/server/index.ts": `import "./broken.ts";\n${SERVER}` });
      await tick(w.options);
      expect(w.status()).toMatchObject({ phase: "rolled_back", target: bad });
      expect([w.head(), (await w.served()).version, existsSync(join(w.repo, "src/server/broken.ts"))]).toEqual([w.first, w.first, false]);
      expect([w.notices.length, w.restarts(), w.held()]).toEqual([1, 2, false]);
    },
    TIMEOUT,
  );

  test(
    "許した版が起動できなかった後に、直した版が来たら、直した版の許可を求める",
    async () => {
      const w = await world();
      const bad = commit(w.origin, { [SKILL]: "!`one`\n", "src/shared/views.ts": 'export function boot() { throw new Error("x"); }\n' });
      writeJson(approvalFile(w.home), { sha: bad, at: Date.now() });
      await tick(w.options);
      await tick(w.options);
      expect(w.status()).toMatchObject({ phase: "rolled_back", target: bad });
      const fixed = commit(w.origin, { "src/shared/views.ts": "export function boot() {}\n" });
      await tick(w.options);
      expect(w.status()).toMatchObject({ phase: "needs_owner", target: fixed, command: `approve ${fixed}` });
      expect(w.head()).toBe(w.first);
      writeJson(approvalFile(w.home), { sha: fixed, at: Date.now() });
      await tick(w.options);
      expect([w.status().phase, w.head()]).toEqual(["current", fixed]);
    },
    TIMEOUT,
  );

  test(
    "起こし直した直後に更新役が落ちても、次の回で仕上げる",
    async () => {
      const w = await world();
      const next = commit(w.origin, { "src/web/page.html": "two" });
      let dead = false;
      const crashing: Launcher = {
        installed: () => true,
        pid: () => {
          if (dead) throw new Error("更新役が落ちた");
          return w.launcher.pid();
        },
        restart: async () => {
          await w.launcher.restart();
          dead = true;
        },
      };
      await expect(tick({ ...w.options, launcher: crashing })).rejects.toThrow("落ちた");
      await tick(w.options);
      expect([w.head(), w.status().phase, w.held(), w.restarts()]).toEqual([next, "current", false, 1]);
    },
    TIMEOUT,
  );

  test(
    "入れ替えの途中で落ちたら、前の版に戻してからやり直す",
    async () => {
      const w = await world();
      const next = commit(w.origin, { "src/web/page.html": "two" });
      run(w.repo, "git", "fetch", "-q");
      run(w.repo, "git", "merge", "-q", "--ff-only", next);
      const previous = join(updateDir(w.home), "previous", "dist");
      mkdirSync(previous, { recursive: true });
      run(w.repo, "mv", "dist/web", join(previous, "web"));
      writeJson(join(updateDir(w.home), "state.json"), { phase: "swapping", from: w.first, to: next, failed: {} });
      await tick(w.options);
      expect([w.head(), w.page(), w.restarts()]).toEqual([w.first, "one", 0]);
      await tick(w.options);
      expect([w.head(), w.page()]).toEqual([next, "two"]);
    },
    TIMEOUT,
  );
});
