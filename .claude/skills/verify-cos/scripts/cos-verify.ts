#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { copyDefaults } from "../../../../src/server/agents.ts";
import type { BotDetail, BotSummary, ConversationSessions, ConversationSummary, LogEvent, ModelSettings, ServerState } from "../../../../src/shared/protocol.ts";
import { DRAFT_TTL_MS } from "../../../../src/web/model/drafts.ts";
import { heavyConversation, HEAVY_END, INPUT_END, OUTPUT_END, OWN_TOOL } from "./heavy.ts";
import { buildSeeds, seedHome, writeSeed } from "./seed.ts";
import { spawnSlowRoute } from "./slow-route.ts";

const SCRIPTS = import.meta.dir;
const REPO = resolve(SCRIPTS, "../../../..");
const FIXTURES = join(REPO, "test", "fixtures");
const RUN_DIR = process.env.COS_VERIFY_RUN ?? join("/tmp", "cos-verify", createHash("sha1").update(REPO).digest("hex").slice(0, 8));
const STATE_FILE = join(RUN_DIR, "state.json");
const PROFILE = "fake";
const GH_ANSWER = join(RUN_DIR, "gh-answer");
// 偽の claude が会話の記録を置き、サーバーが読む場所。本物の ~/.claude は使わない。
const CLAUDE_DIR = join(RUN_DIR, "claude");
const NEW_CONVERSATION_READY_MS = 3000;
// Mac のネットワークのインターフェースが増減すると、Chrome は 127.0.0.1 への通信も落とす。
// 仮想マシンが vmenet と bridge を作り直す数秒のあいだ続く（2026-12-27、ほかのセッションの
// 仮想マシンが bridge103 を消した時刻に、台本の読み込みが net::ERR_NETWORK_CHANGED で3回続けて落ちた）。
const TRANSIENT_BROWSER_FAILURE = /no response came back|ERR_NETWORK_CHANGED|page_wedged|stopped responding/;
const BROWSER_ATTEMPTS = 6;
const FEATURE_ATTEMPTS = 2;
const FEATURES = ["chat", "delegation", "limits", "bots", "running", "pipeline", "records", "open", "scroll", "site", "attention", "sending"] as const;
const PUBLIC_HOST = "cos-api.verify";
type Feature = (typeof FEATURES)[number];

type State = {
  pid: number;
  port: number;
  url: string;
  runDir: string;
  home: string;
  camHome: string;
  launcher: string;
  agentsRoot: string;
  session: string;
  evidenceDir: string;
  startedAt: string;
  copiedRecords: number;
  sitePid: number;
  siteUrl: string;
};

type Check = { feature: string; step: string; ok: boolean; detail: string };

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

function sh(cmd: string[], options: { cwd?: string; timeoutMs?: number } = {}): { code: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync(cmd, { cwd: options.cwd, timeout: options.timeoutMs ?? 120_000, stdout: "pipe", stderr: "pipe" });
  return { code: result.exitCode ?? 1, stdout: result.stdout.toString().trim(), stderr: result.stderr.toString().trim() };
}

function die(message: string): never {
  console.error(`verify-cos: ${message}`);
  process.exit(1);
}

function mainCheckout(): string {
  const common = sh(["git", "-C", REPO, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (common.code !== 0 || common.stdout === "") die(`git の共通ディレクトリが分からない: ${common.stderr}`);
  return dirname(common.stdout);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function commandOf(pid: number): string {
  return sh(["ps", "-p", String(pid), "-o", "command="]).stdout;
}

function listenersOn(port: number): number[] {
  return sh(["lsof", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"])
    .stdout.split("\n")
    .filter((line) => line !== "")
    .map(Number);
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.on("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => done(port));
    });
  });
}

function environmentOf(pid: number): string {
  return sh(["ps", "eww", "-p", String(pid), "-o", "command="]).stdout;
}

function usesFakeClaude(state: State): boolean {
  const environment = environmentOf(state.pid);
  return (
    state.launcher.startsWith(`${state.runDir}/`) &&
    environment.includes(`CAM_HOME=${state.camHome}`) &&
    environment.includes(`COS_PROFILE=${PROFILE}`) &&
    existsSync(state.launcher) &&
    readFileSync(state.launcher, "utf8").includes("fake-claude.ts")
  );
}

function guard(state: State): void {
  if (!alive(state.pid)) die(`サーバー（pid ${state.pid}）が動いていない。launch からやり直す`);
  if (!listenersOn(state.port).includes(state.pid)) die(`port ${state.port} を聞いているのが自分の pid ${state.pid} ではない。送信しない`);
  if (!usesFakeClaude(state)) die("サーバーの claude の起動コマンドが一時ディレクトリの偽物だと確かめられない。送信しない");
}

function readState(): State {
  if (!existsSync(STATE_FILE)) die(`起動していない（${STATE_FILE} が無い）。先に launch を流す`);
  return JSON.parse(readFileSync(STATE_FILE, "utf8")) as State;
}

async function api<T>(state: State, path: string): Promise<T> {
  const response = await fetch(`${state.url}${path}`);
  if (!response.ok) throw new Error(`${path} が ${response.status} を返した`);
  return (await response.json()) as T;
}

function jobStatuses(log: LogEvent[]): Map<string, string> {
  const statuses = new Map<string, string>();
  for (const event of log) if (event.kind === "job_finished") statuses.set(event.jobId, event.status);
  return statuses;
}

function readLog(state: State, id: string): LogEvent[] {
  return readFileSync(join(state.home, "conversations", `${id}.jsonl`), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as LogEvent);
}

function stamp(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function serverEnvironment(state: Pick<State, "home" | "agentsRoot" | "camHome" | "port" | "siteUrl">): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("COS_")) env[key] = value;
  }
  return {
    ...env,
    COS_HOME: state.home,
    COS_SPACE: join(state.home, "space"),
    COS_AGENTS_ROOT: state.agentsRoot,
    COS_PORT: String(state.port),
    COS_PUBLIC_HOSTS: PUBLIC_HOST,
    COS_ALLOWED_ORIGINS: state.siteUrl,
    COS_PROFILE: PROFILE,
    COS_BASH_GUARD: "",
    COS_MAX_BOTS: "16",
    CAM_HOME: state.camHome,
    CLAUDE_CONFIG_DIR: CLAUDE_DIR,
    FAKE_CLAUDE_LOG: join(RUN_DIR, "fake-claude.log"),
    FAKE_CLAUDE_SPEED: process.env.FAKE_CLAUDE_SPEED ?? "1",
    // gh は本物を呼ばず、GH_ANSWER の中身を返す偽物にする。
    PATH: `${join(RUN_DIR, "bin")}:${process.env.PATH}`,
  };
}

function startServer(state: Pick<State, "home" | "agentsRoot" | "camHome" | "port" | "siteUrl">): number {
  const log = openSync(join(RUN_DIR, "server.log"), "a");
  const server = Bun.spawn(["bun", "run", "src/server/index.ts"], { cwd: REPO, env: serverEnvironment(state), stdin: "ignore", stdout: log, stderr: log });
  server.unref();
  Bun.spawn(["caffeinate", "-i", "-w", String(server.pid)], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
  return server.pid;
}

async function waitForServer(state: State): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const ready = await api<ServerState>(state, "/api/state").then(
      (serverState) => serverState.space.startsWith(RUN_DIR),
      () => false,
    );
    if (ready) return;
    if (!alive(state.pid) || Date.now() > deadline) {
      die(`サーバーが使える状態にならなかった。ログ: ${join(RUN_DIR, "server.log")}\n${readFileSync(join(RUN_DIR, "server.log"), "utf8")}`);
    }
    await sleep(200);
  }
}

async function stopProcess(pid: number, command: string): Promise<void> {
  if (!alive(pid)) return;
  if (!commandOf(pid).includes(command)) die(`pid ${pid} はこの検証のプロセスではないので、止めない: ${commandOf(pid)}`);
  process.kill(pid, "SIGTERM");
  const deadline = Date.now() + 5000;
  while (alive(pid) && Date.now() < deadline) await sleep(100);
  if (alive(pid)) process.kill(pid, "SIGKILL");
}

async function launch(): Promise<State> {
  if (existsSync(STATE_FILE)) {
    const previous = JSON.parse(readFileSync(STATE_FILE, "utf8")) as State;
    if (alive(previous.pid)) die(`前の検証のサーバー（pid ${previous.pid}）がまだ動いている。先に cleanup を流す`);
  }
  rmSync(RUN_DIR, { recursive: true, force: true });
  mkdirSync(RUN_DIR, { recursive: true });

  const build = sh(["bun", "run", "build"], { cwd: REPO });
  if (build.code !== 0) die(`bun run build が失敗した\n${build.stdout}\n${build.stderr}`);
  const siteBuild = sh(["bun", "run", "build:site"], { cwd: REPO });
  if (siteBuild.code !== 0) die(`bun run build:site が失敗した\n${siteBuild.stdout}\n${siteBuild.stderr}`);

  const records = process.env.COS_VERIFY_RECORDS ?? join(mainCheckout(), "artifacts", "ui-fixture-home");
  const home = join(RUN_DIR, "home");
  const seeded = seedHome({ home, fixturesDir: FIXTURES, records: existsSync(records) ? records : undefined });

  const camHome = join(RUN_DIR, "cam");
  const launcher = join(camHome, "bin", PROFILE);
  mkdirSync(dirname(launcher), { recursive: true });
  writeFileSync(launcher, `#!/bin/bash\nexport CLAUDE_CONFIG_DIR=${JSON.stringify(CLAUDE_DIR)}\nexec bun ${JSON.stringify(join(SCRIPTS, "fake-claude.ts"))} "$@"\n`);
  chmodSync(launcher, 0o755);

  const agentsRoot = join(RUN_DIR, "agents-root");
  const agentsDir = join(agentsRoot, ".claude", "agents");
  mkdirSync(agentsDir, { recursive: true });
  copyDefaults(join(REPO, ".claude", "agents"), agentsDir);
  cpSync(join(SCRIPTS, "..", "seed", "agents"), agentsDir, { recursive: true });

  const fakeGh = join(RUN_DIR, "bin", "gh");
  mkdirSync(dirname(fakeGh), { recursive: true });
  writeFileSync(GH_ANSWER, "fail");
  // pr view には PR を1つ、pr list には空の一覧を返す。中身が fail なら失敗する。
  writeFileSync(fakeGh, `#!/bin/bash\nanswer=$(cat ${JSON.stringify(GH_ANSWER)})\nif [ "$answer" = fail ]; then echo "HTTP 502" >&2; exit 1; fi\nif [ "$2" = list ]; then echo "[]"; else echo "$answer"; fi\n`);
  chmodSync(fakeGh, 0o755);

  const port = await freePort();
  const sitePort = await freePort();
  const siteUrl = `http://127.0.0.1:${sitePort}`;
  const pid = startServer({ home, agentsRoot, camHome, port, siteUrl });
  const siteLogFile = join(RUN_DIR, "site.log");
  const site = Bun.spawn(["bun", join(SCRIPTS, "site-fixture.ts"), String(sitePort), String(port), PUBLIC_HOST], {
    cwd: REPO,
    stdin: "ignore",
    stdout: Bun.file(siteLogFile),
    stderr: Bun.file(siteLogFile),
  });
  site.unref();

  const state: State = {
    pid,
    port,
    url: `http://127.0.0.1:${port}`,
    runDir: RUN_DIR,
    home,
    camHome,
    launcher,
    agentsRoot,
    session: `cos-verify-${stamp()}`,
    evidenceDir: join(process.env.COS_VERIFY_EVIDENCE ?? join(mainCheckout(), "artifacts", "verify"), stamp()),
    startedAt: new Date().toISOString(),
    copiedRecords: seeded.copied,
    sitePid: site.pid,
    siteUrl,
  };
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  mkdirSync(state.evidenceDir, { recursive: true });

  await waitForServer(state);
  await waitForServer({ ...state, url: siteUrl });

  console.log(`launch: ${state.url}（pid ${state.pid}）`);
  console.log(`  サイト ${siteUrl}（pid ${site.pid}）`);
  console.log(`  記録 ${home}（seed ${seeded.seeded.length}本、写した本物の記録 ${seeded.copied}本）`);
  console.log(`  起動コマンド ${launcher}`);
  console.log(`  証拠 ${state.evidenceDir}`);
  return state;
}

async function doctor(): Promise<boolean> {
  const state = readState();
  const results: Array<[string, boolean, string]> = [];
  const add = (name: string, ok: boolean, detail = "") => results.push([name, ok, detail]);

  add("サーバーの pid が生きている", alive(state.pid), `pid ${state.pid}`);
  add("pid がこの検証の起動したサーバー", commandOf(state.pid).includes("src/server/index.ts"), commandOf(state.pid));
  const owners = listenersOn(state.port);
  add("ポートを聞いているのが自分の pid", owners.includes(state.pid), `port ${state.port} → ${owners.join(",") || "なし"}`);

  const serverState = await api<ServerState>(state, "/api/state").catch(() => undefined);
  add("/api/state が返る", serverState !== undefined);
  const throughSite = await fetch(`${state.siteUrl}/api/state`).then((response) => response.status, () => 0);
  const nobody = await fetch(`${state.siteUrl}/api/state?as=nobody`).then((response) => response.status, () => 0);
  add("サイトの Worker を通ってサーバーに届き、JWT が無ければ止まる", throughSite === 200 && nobody === 401, `${throughSite} と ${nobody}`);
  add("作業場所が一時ディレクトリの中", serverState?.space.startsWith(state.runDir) === true, serverState?.space ?? "");
  add("bot の定義の置き場が一時ディレクトリの中", serverState?.agentsDir.startsWith(state.runDir) === true, serverState?.agentsDir ?? "");

  const listing = sh(["ls", "-l", state.launcher]);
  const launcherBody = existsSync(state.launcher) ? readFileSync(state.launcher, "utf8") : "";
  add(
    "claude の起動コマンドが一時ディレクトリの偽物",
    listing.code === 0 && state.launcher.startsWith(state.runDir) && launcherBody.includes("fake-claude.ts"),
    listing.stdout || listing.stderr,
  );
  add("サーバーの環境が、その起動コマンドを指している", usesFakeClaude(state), `CAM_HOME=${state.camHome} COS_PROFILE=${PROFILE}`);

  const page = await fetch(`${state.url}/`).then(
    (response) => response.text(),
    () => "",
  );
  const built = join(REPO, "dist", "web", "index.html");
  add("画面がこの checkout のビルド", existsSync(built) && page === readFileSync(built, "utf8"), built);

  const conversations = await api<ConversationSummary[]>(state, "/api/conversations").catch(() => []);
  add("seed の会話が入っている", conversations.some((conversation) => conversation.id === "c-seed-two-bots"), `${conversations.length}本`);
  const browser = sh(["agent-browser", "--version"]);
  add("agent-browser が使える", browser.code === 0, browser.stdout);

  for (const [name, ok, detail] of results) console.log(`${ok ? "ok  " : "NG  "} ${name}${detail ? `（${detail}）` : ""}`);
  return results.every(([, ok]) => ok);
}

class NetworkWatch {
  private last = interfaces();
  private changes = 0;
  private readonly timer = setInterval(() => this.sample(), 400);

  private sample(): void {
    const now = interfaces();
    if (now !== this.last) this.changes++;
    this.last = now;
  }

  stop(): number {
    clearInterval(this.timer);
    this.sample();
    return this.changes;
  }
}

function interfaces(): string {
  return sh(["ifconfig", "-a"])
    .stdout.split("\n")
    .filter((line) => /^[a-z0-9]+: |^\s+inet6? /.test(line))
    .map((line) => line.trim().split(/\s+/).slice(0, 2).join(" "))
    .join("\n");
}

class Browser {
  networkErrors = 0;

  constructor(
    private readonly state: State,
    private readonly feature: string,
  ) {}

  private ab(args: string[], repeatable = false): string {
    for (let attempt = 1; ; attempt++) {
      const result = sh(["agent-browser", "--session", this.state.session, ...args], { timeoutMs: 60_000 });
      if (result.code === 0) return result.stdout;
      const message = result.stderr || result.stdout;
      if (message.includes("ERR_NETWORK_CHANGED")) this.networkErrors++;
      if (!repeatable || attempt >= BROWSER_ATTEMPTS || !TRANSIENT_BROWSER_FAILURE.test(message)) {
        throw new Error(`agent-browser ${args.join(" ")} が失敗した（${attempt}回目）: ${message}`);
      }
      console.log(`RETRY ${this.feature} / agent-browser ${args[0]}（${attempt}回目）— ${message.split("\n")[0]}`);
      Bun.sleepSync(1000 * attempt);
    }
  }

  open(path: string): void {
    this.ab(["open", `${this.state.url}${path}`], true);
  }

  click(selector: string): void {
    this.ab(["click", selector]);
  }

  focus(selector: string): void {
    this.ab(["focus", selector]);
  }

  fill(selector: string, text: string): void {
    this.ab(["fill", selector, text]);
  }

  abortRequests(path: string): void {
    this.ab(["network", "route", `${this.state.url}${path}`, "--abort"]);
  }

  answerRequests(path: string, body: unknown): void {
    this.ab(["network", "route", `${this.state.url}${path}`, "--body", JSON.stringify(body)]);
  }

  restoreRequests(): void {
    this.ab(["network", "unroute"], true);
  }

  viewport(width: number, height: number, scale = 1): void {
    this.ab(["set", "viewport", String(width), String(height), String(scale)]);
  }

  reducedMotion(on: boolean): void {
    this.ab(["set", "media", "light", ...(on ? ["reduced-motion"] : [])]);
  }

  select(selector: string, value: string): void {
    this.ab(["select", selector, value]);
  }

  mouse(x: number, y: number, wheel: number): void {
    this.ab(["mouse", "move", String(x), String(y)]);
    this.ab(["mouse", "wheel", String(wheel)]);
  }

  press(key: string): void {
    this.ab(["press", key]);
  }

  errors(): string[] {
    const lines = [this.ab(["errors"], true), ...this.ab(["console"], true).split("\n").filter((line) => /^\s*\[(error|warning)\]/i.test(line))];
    return lines.filter((line) => line.trim() !== "" && !/ERR_NETWORK_CHANGED|ERR_FAILED|no (page )?errors/i.test(line));
  }

  eval<T>(expression: string): T {
    const output = this.ab(["eval", `JSON.stringify(${expression})`], true);
    return JSON.parse(JSON.parse(output) as string) as T;
  }

  async until<T>(what: string, expression: string, accept: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    let last: T | undefined;
    for (;;) {
      last = this.eval<T>(expression);
      if (accept(last)) return last;
      if (Date.now() > deadline) throw new Error(`${what} を待ったが、${timeoutMs}ms で成り立たなかった。最後の値: ${JSON.stringify(last)}`);
      await sleep(250);
    }
  }

  // 要素だけの撮影は、撮る間にページの幅を1pxにすることがあり、サイドバーが作り直される。
  screenshot(name: string): string {
    const path = join(this.state.evidenceDir, `${this.feature}-${name}.png`);
    this.ab(["screenshot", path], true);
    return path;
  }

  close(): void {
    sh(["agent-browser", "--session", this.state.session, "close"], { timeoutMs: 20_000 });
  }
}

type Root = { id: string; status: string; loaded: string; runningJobs: number } | null;
type Card = { id: string; bot: string; status: string; parts: string[]; live: number; tools: number; steps: number };

const COS_TEXT = `[data-slot="aui_assistant-message-content"] > .aui-md`;
const CLOSED_CARD = `[data-job-id] > [data-slot="task-card-header"] > button[aria-expanded="false"]`;
const TOGGLE_BAR = '[data-testid="toggle-bot-bar"]';
const BAR = `(() => {
  const toggle = document.querySelector('${TOGGLE_BAR}');
  const bar = document.querySelector('[data-part="bot-bar"]');
  return {
    count: toggle ? Number(toggle.dataset.runningCount) : null,
    expanded: toggle?.getAttribute("aria-expanded") ?? null,
    open: bar !== null && !bar.hidden,
    bots: [...document.querySelectorAll('[data-part="job-list"] [data-job-id][data-job-status="running"]')].reduce((all, e) => ({ ...all, [e.dataset.botId]: (all[e.dataset.botId] ?? 0) + 1 }), {}),
  };
})()`;
type Bar = { count: number | null; expanded: string | null; open: boolean; bots: Record<string, number> };
// バーが画面の中にあり、入力欄を塞がず、横にはみ出さないこと。
const BAR_LAYOUT = `(() => {
  const bar = document.querySelector('[data-part="bot-bar"]').getBoundingClientRect();
  const input = document.querySelector('[data-testid="composer-input"]').getBoundingClientRect();
  return { inside: bar.left >= 0 && bar.right <= innerWidth && bar.top >= 0 && bar.bottom <= innerHeight, clearOfComposer: bar.bottom <= input.top || bar.left >= input.right, overflow: document.documentElement.scrollWidth - innerWidth };
})()`;
// 低い画面や長い入力で、重ねたバーが入力欄にかからず、バーの中身は送って読めること。
const LOW_SCREENS: Array<[number, number]> = [[844, 390], [667, 375], [390, 500]];
const LOW_LAYOUT = `(() => {
  const bar = document.querySelector('[data-part="bot-bar"]').getBoundingClientRect();
  const input = document.querySelector('[data-testid="composer-input"]').getBoundingClientRect();
  const scroll = document.querySelector('[data-part="bot-bar-scroll"]');
  scroll.scrollTop = scroll.scrollHeight;
  const last = [...scroll.querySelectorAll('[data-job-id]')].at(-1).getBoundingClientRect();
  const view = scroll.getBoundingClientRect();
  const scrolled = last.bottom <= view.bottom + 1;
  scroll.scrollTop = 0;
  return { covered: bar.left >= input.right ? 0 : Math.max(0, Math.round(bar.bottom - input.top)), view: Math.round(view.height), scrolled, lines: Math.round(input.height) };
})()`;
type LowLayout = { covered: number; view: number; scrolled: boolean; lines: number };
// 8行の入力では空きが足りない画面がある。重なり方を、同じ画面でバーを main の寸法（40dvh、16rem）にした場合と比べる。
const COVER_AGAINST_MAIN = `(() => {
  const bar = document.querySelector('[data-part="bot-bar"]');
  const input = document.querySelector('[data-testid="composer-input"]');
  const measure = () => {
    const a = bar.getBoundingClientRect();
    const b = input.getBoundingClientRect();
    const width = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
    const height = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    return { area: Math.round(width * height), height: width ? Math.round(height) : 0, width: Math.round(a.width), topCenterHitsInput: input.contains(document.elementFromPoint(b.left + b.width / 2, b.top + 1)) };
  };
  const pr = measure();
  Object.assign(bar.style, { maxHeight: "40dvh", width: "min(16rem, calc(100% - 1rem))" });
  const main = measure();
  bar.style.maxHeight = bar.style.width = "";
  return { pr, main };
})()`;
type Cover = { area: number; height: number; width: number; topCenterHitsInput: boolean };

async function checkLowScreens(run: Run): Promise<void> {
  const { browser } = run;
  const input = '[data-testid="composer-input"]';
  for (const [width, height] of LOW_SCREENS) {
    browser.viewport(width, height, 2);
    for (const lines of [1, 4]) {
      browser.fill(input, Array.from({ length: lines }, (_, i) => `${i + 1}行目`).join("\n"));
      await sleep(400);
      const low = browser.eval<LowLayout>(LOW_LAYOUT);
      run.check(`${width}x${height}の${lines}行の入力で、バーが入力欄にかからず、中身を送って読める`, low.covered === 0 && low.view >= 40 && low.scrolled, JSON.stringify(low));
      browser.screenshot(`06-low-${width}x${height}-${lines}`);
    }
    browser.fill(input, Array.from({ length: 8 }, (_, i) => `${i + 1}行目`).join("\n"));
    await sleep(400);
    const { pr, main } = browser.eval<{ pr: Cover; main: Cover }>(COVER_AGAINST_MAIN);
    run.check(
      `${width}x${height}の8行の入力で、バーが入力欄を覆う広さ、高さ、幅がmain以下で、入力欄の上端中央を押せる`,
      pr.area <= main.area && pr.height <= main.height && (pr.area === 0 || pr.width <= main.width) && pr.topCenterHitsInput,
      JSON.stringify({ pr, main }),
    );
    browser.screenshot(`06-low-${width}x${height}-8`);
    const header = '[data-part="job-list"] > [data-job-id] > [data-slot="task-card-header"] > button';
    const expanded = `document.querySelector('${header}').getAttribute("aria-expanded")`;
    browser.click(header);
    run.same(`${width}x${height}でも、バーのカードを押して開ける`, browser.eval<string>(expanded), "true");
    browser.click(header);
  }
  browser.fill(input, "");
}

// bot の稼働のカードは右のバーにだけある。
const CARDS_IN_CHAT = `document.querySelectorAll('[data-conversation-id] :is([data-job-id], [data-slot="task-card"])').length`;
const FOCUSED = (jobId: string) => `(() => { const card = document.getElementById(${JSON.stringify(`job-${jobId}`)}); const box = card?.getBoundingClientRect(); return { focused: card?.dataset.focused === "true", visible: box !== undefined && box.height > 0 && box.bottom > 0 && box.top < innerHeight, hash: location.hash }; })()`;
type Focused = { focused: boolean; visible: boolean; hash: string };
const COMPOSER_READY = `(() => { const input = document.querySelector('[data-testid="composer-input"]'); return input !== null && !input.disabled && document.activeElement === input; })()`;
const COMPOSING_ENTER = `(() => { const input = document.querySelector('[data-testid="composer-input"]'); input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); return input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true })) && input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); })()`;
const ROOT = `(() => { const r = document.querySelector("[data-conversation-id]"); return r ? { id: r.dataset.conversationId, status: r.dataset.runStatus, loaded: r.dataset.loaded, runningJobs: Number(r.dataset.runningJobs) } : null; })()`;
const CARDS = `[...document.querySelectorAll('[data-part="job-list"] > [data-job-id]')].reverse().flatMap((top) => [top, ...top.querySelectorAll("[data-job-id]")]).map((e) => ({ id: e.dataset.jobId, bot: e.dataset.botId, status: e.dataset.jobStatus, parts: [...e.querySelectorAll('[data-slot="task-card-transcript"] > [data-part]')].map((p) => p.dataset.part), live: e.querySelector('[data-part="live"]')?.textContent.length ?? 0, tools: e.querySelectorAll("[data-tool-id]").length, steps: Number(e.dataset.stepCount) }))`;
const COUNTS = `({ users: document.querySelectorAll('[data-role="user"]').length, cos: document.querySelectorAll('[data-role="assistant"]').length, stop: document.querySelector('[data-testid="stop"]') !== null, notices: [...document.querySelectorAll('[data-part="run-notice"]')].map((e) => ({ status: e.dataset.status, interrupted: e.dataset.interrupted ?? "" })), banners: [...document.querySelectorAll('[data-testid="limit-banner"]')].map((e) => ({ resetsAt: e.dataset.resetsAt, expired: e.dataset.expired, source: e.dataset.source })) })`;
const WATCH_STREAM = `(() => { window.__cosLengths = []; new MutationObserver(() => { const root = document.querySelector("[data-conversation-id]"); if (root?.dataset.runStatus !== "running") return; const all = document.querySelectorAll('[data-role="assistant"]'); const length = all[all.length - 1]?.querySelector('${COS_TEXT}')?.textContent.length ?? 0; const seen = window.__cosLengths; if (length > 0 && seen[seen.length - 1] !== length) seen.push(length); }).observe(document.body, { subtree: true, childList: true, characterData: true }); return true; })()`;
const PAGE_DIAGNOSTICS = `({ href: location.href, sinceLoadMs: Math.round(performance.now()), root: { ...document.querySelector("[data-conversation-id]")?.dataset }, requests: performance.getEntriesByType("resource").filter((entry) => entry.name.includes("/api/")).slice(-14).map((entry) => [entry.name.replace(location.origin, ""), Math.round(entry.startTime), Math.round(entry.duration), entry.responseStatus]) })`;
const LAST_COS_LENGTH = `(() => { const all = document.querySelectorAll('[data-role="assistant"]'); const last = all[all.length - 1]; return { status: document.querySelector("[data-conversation-id]")?.dataset.runStatus ?? "", length: last?.querySelector('${COS_TEXT}')?.textContent.length ?? 0 }; })()`;

type Counts = {
  users: number;
  cos: number;
  stop: boolean;
  notices: Array<{ status: string; interrupted: string }>;
  banners: Array<{ resetsAt: string; expired: string; source: string }>;
};

class Run {
  readonly browser: Browser;

  constructor(
    readonly state: State,
    readonly feature: Feature,
    readonly checks: Check[] = [],
  ) {
    this.browser = new Browser(state, feature);
  }

  check(step: string, ok: boolean, detail = ""): void {
    this.checks.push({ feature: this.feature, step, ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"} ${this.feature} / ${step}${detail ? ` — ${detail}` : ""}`);
  }

  same(step: string, actual: unknown, expected: unknown): void {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    this.check(step, a === e, a === e ? "" : `画面 ${a.slice(0, 300)} / 期待 ${e.slice(0, 300)}`);
  }

  async openConversation(id: string): Promise<void> {
    this.browser.open(`/c/${id}`);
    await this.browser.until<Root>(`会話 ${id} の読み込み`, ROOT, (root) => root?.id === id && root.loaded === "true");
    await sleep(400);
  }

  async newConversation(): Promise<void> {
    this.browser.click('[data-testid="new-conversation"]');
    await this.browser.until<Root>(
      "新しい会話がすぐ使える",
      ROOT,
      (value) => value !== null && value.id === "" && value.status === "idle" && value.loaded === "true",
      NEW_CONVERSATION_READY_MS,
    );
    await this.browser.until<boolean>("新しい会話の入力欄にカーソルがある", COMPOSER_READY, (ready) => ready, NEW_CONVERSATION_READY_MS);
  }

  async createdId(): Promise<string> {
    const root = await this.browser.until<Root>("送信で会話が作られる", ROOT, (value) => value !== null && value.id !== "" && value.loaded === "true");
    return root!.id;
  }

  openActivity(): void {
    if (this.browser.eval<Bar>(BAR).expanded === "false") this.browser.click(TOGGLE_BAR);
  }

  openCards(): void {
    this.openActivity();
    for (let count = this.browser.eval<number>(`document.querySelectorAll('${CLOSED_CARD}').length`); count > 0; count--) {
      this.browser.click(CLOSED_CARD);
    }
  }

  async send(text: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      this.browser.fill('[data-testid="composer-input"]', text);
      this.browser.click('[data-testid="composer-send"]');
      await sleep(600);
      const error = this.browser.eval<string | null>(`document.querySelector('[data-part="send-error"]')?.textContent ?? null`);
      if (error === null) return;
      if (attempt >= 3 || !error.includes("Failed to fetch")) throw new Error(`送信が断られた（${attempt}回目）: ${error}`);
      console.log(`RETRY ${this.feature} / 送信（${attempt}回目）— ${error}`);
      await sleep(2000 * attempt);
    }
  }

  async sendWithEnter(text: string): Promise<void> {
    this.browser.fill('[data-testid="composer-input"]', text);
    this.browser.press("Enter");
  }

  async status(expected: string, timeoutMs = 30_000): Promise<void> {
    await this.browser.until<Root>(`data-run-status=${expected}`, ROOT, (root) => root?.status === expected, timeoutMs);
    await sleep(300);
  }

  // bot が全部終わり、知らせを受けた CoS の返事も終わるまで待つ。
  async settled(timeoutMs = 90_000): Promise<void> {
    await this.browser.until<Root>("bot も CoS の返事も終わる", ROOT, (root) => root !== null && root.status !== "running" && root.runningJobs === 0, timeoutMs);
    const id = this.browser.eval<Root>(ROOT)!.id;
    const deadline = Date.now() + timeoutMs;
    while ((await api<ConversationSummary>(this.state, `/api/conversations/${id}`)).running) {
      if (Date.now() > deadline) throw new Error(`会話 ${id} が ${timeoutMs}ms で終わらない`);
      await sleep(250);
    }
    await this.browser.until<Root>("画面も終わった形になる", ROOT, (root) => root?.status !== "running" && root?.runningJobs === 0);
    await sleep(300);
  }

  noErrors(): void {
    const errors = this.browser.errors();
    this.check("ページのエラーが出ていない", errors.length === 0, errors.join(" / ").slice(0, 400));
  }

  offline(): void {
    const urls = this.browser.eval<string[]>(`[location.href, ...performance.getEntriesByType("resource").map((entry) => entry.name)]`);
    const outside = urls.filter((url) => !url.startsWith(this.state.url) && !url.startsWith("data:"));
    this.check("外へ通信していない", outside.length === 0, outside.length === 0 ? `${urls.length}件すべて ${this.state.url}` : outside.join(", "));
  }
}

const IMAGES_ID = "c-seed-images";
const LOCAL_IMAGES = `[...document.querySelectorAll('[data-part="local-image"]')].map((e) => ({ name: e.querySelector("figcaption").textContent, state: e.dataset.state, width: e.querySelector("img").naturalWidth }))`;
type Shown = Array<{ name: string; state: string; width: number }>;

// bot が作業の置き場に作った画像と、そのパスを書いた過去の返事を置いて、開く。
async function openImages(run: Run, local: State): Promise<Shown> {
  const dir = join(local.home, "space", "work", "verify");
  mkdirSync(dir, { recursive: true });
  const png = join(dir, "compare.png");
  const svg = join(dir, "icon.svg");
  cpSync(join(REPO, "src", "web", "public", "apple-touch-icon.png"), png);
  writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="400"><rect width="800" height="400" fill="#000"/><rect x="800" width="800" height="400" fill="#fff"/></svg>');
  const text = ["比較画像：", "", `- \`${png}\``, `- [大きい方](${svg})`, `- 置き場の外 ${join(local.home, "space", "none.png")}`].join("\n");
  const at = new Date().toISOString();
  writeSeed(local.home, {
    id: IMAGES_ID,
    title: "画像を見せて",
    lastStatus: "done",
    events: [
      { kind: "user", text: "画像を見せて", seq: 1, at },
      { kind: "text", text, seq: 2, at },
      { kind: "run_finished", status: "done", durationMs: 1, seq: 3, at },
    ],
  });
  await run.openConversation(IMAGES_ID);
  return run.browser.until<Shown>("画像の読み込み", LOCAL_IMAGES, (value) => value.length === 2 && value.every((image) => image.state === "shown"));
}

async function driveImages(run: Run): Promise<void> {
  const { browser } = run;
  const shown = await openImages(run, run.state);
  run.check("過去の返事のパスが画像になり、置き場の外は文字のまま", shown.every((image) => image.width > 0), JSON.stringify(shown));
  browser.screenshot("09-images");
  browser.click('[data-part="local-image"]:last-of-type > button');
  const DIALOG = `(() => { const dialog = document.querySelector("dialog[open]"); if (!dialog) return null; const box = dialog.getBoundingClientRect(); return { inside: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight, width: Math.round(dialog.querySelector("img").getBoundingClientRect().width) }; })()`;
  type Open = { inside: boolean; width: number } | null;
  const fitted = await browser.until<Open>("大きく表示する", DIALOG, (value) => value !== null);
  browser.click("dialog[open] button[data-actual]");
  const actual = await browser.until<Open>("原寸にする", DIALOG, (value) => value !== null && value.width === 1600);
  run.check("押すと大きく出て、もう1回押すと原寸になる", fitted!.inside && actual!.inside && fitted!.width < 1600, JSON.stringify({ fitted, actual }));
  browser.screenshot("10-image-zoomed");
  browser.press("Escape");
  await browser.until<Open>("Esc で閉じる", DIALOG, (value) => value === null);
  run.check("Esc で閉じる", true);

  const size = browser.eval<[number, number]>("[innerWidth, innerHeight]");
  browser.viewport(375, 740);
  browser.eval<null>(`(document.documentElement.classList.add("dark"), null)`);
  await sleep(600);
  const narrow = browser.eval<{ overflow: number; inside: boolean }>(`({ overflow: document.documentElement.scrollWidth - innerWidth, inside: [...document.querySelectorAll('[data-part="local-image"] > button')].every((e) => { const box = e.getBoundingClientRect(); return box.left >= 0 && box.right <= innerWidth && box.width > 0; }) })`);
  run.same("狭い画面とダークテーマで、画像がはみ出さない", narrow, { overflow: 0, inside: true });
  browser.screenshot("11-images-narrow-dark");
  browser.eval<null>(`(document.documentElement.classList.remove("dark"), null)`);
  browser.viewport(...size);
}

async function driveChat(run: Run): Promise<void> {
  const { browser, state } = run;
  browser.open("/");
  await browser.until<Root>("最初の画面が新しい会話で開く", ROOT, (root) => root?.id === "" && root.loaded === "true");
  await browser.until<boolean>("最初の画面の入力欄", COMPOSER_READY, (ready) => ready);
  run.check("開いてすぐ入力欄にカーソルがある", true);
  await browser.until<number>("会話の一覧", `document.querySelectorAll("[data-conversation-link]").length`, (count) => count > 0);
  const listed = await api<ConversationSummary[]>(state, "/api/conversations");
  const links = browser.eval<string[]>(`[...document.querySelectorAll("[data-conversation-link]")].map((e) => e.dataset.conversationLink)`);
  run.same("会話の一覧が API と同じ", links, listed.map((conversation) => conversation.id));

  for (const { id: past } of listed.slice(0, 8)) await run.openConversation(past);
  run.check("会話のページを8回続けて開いても、読み込みが止まらない", true);
  browser.eval<null>("(history.back(), null)");
  const previous = listed.slice(0, 8).at(-2)!.id;
  await browser.until<Connection & { id: string | null }>(
    "戻る操作で前の会話につながる",
    `({ ...${CONNECTION}, id: document.querySelector("[data-conversation-id]")?.dataset.conversationId ?? null })`,
    (value) => value.id === previous && value.state === "open" && !value.notice,
  );
  run.check("戻る操作で開いた前の会話も、サーバーにつながる", true);

  await run.openConversation(listed[0]!.id);
  run.same("一覧から過去の会話が開く", browser.eval<Root>(ROOT)?.id, listed[0]!.id);
  await run.newConversation();
  run.same("新しい会話が idle で開く", browser.eval<string>("location.pathname"), "/");
  run.same("送信の前は、空の会話を作らない", (await api<ConversationSummary[]>(state, "/api/conversations")).length, listed.length);
  browser.screenshot("01-new");

  browser.fill('[data-testid="composer-input"]', "へんかん");
  browser.eval<boolean>(COMPOSING_ENTER);
  await sleep(600);
  const composing = browser.eval<{ users: number; value: string }>(
    `({ users: document.querySelectorAll('[data-role="user"]').length, value: document.querySelector('[data-testid="composer-input"]').value })`,
  );
  run.same("変換中の Enter では送信されない", composing, { users: 0, value: "へんかん" });
  browser.fill('[data-testid="composer-input"]', "");

  browser.eval<boolean>(WATCH_STREAM);
  await run.sendWithEnter("ありがとう");
  const id = await run.createdId();
  run.check("送信すると会話がサーバーに出来る", (await api<ConversationSummary[]>(state, "/api/conversations")).some((conversation) => conversation.id === id), id);
  run.same("URL が会話のものになる", browser.eval<string>("location.pathname"), `/c/${id}`);
  await run.status("done");
  const lengths = browser.eval<number[]>("window.__cosLengths");
  const growing = lengths.every((length, index) => index === 0 || length > lengths[index - 1]!);
  run.check("CoS の文が流れてくる途中も出る", lengths.length >= 3 && growing, `動いている間の文字数 ${lengths.join(" → ")}`);
  const counts = browser.eval<Counts>(COUNTS);
  run.same("発言が1往復ぶん出る", { users: counts.users, cos: counts.cos, stop: counts.stop }, { users: 1, cos: 1, stop: false });
  const log = readLog(state, id);
  run.same("記録に1通ぶんが残る", log.map((event) => event.kind), ["user_queued", "user", "run_started", "text", "run_finished"]);
  const startedRun = log.find((event) => event.kind === "run_started");
  run.same("答えたのは偽の claude", startedRun?.kind === "run_started" ? startedRun.profile : undefined, PROFILE);
  browser.screenshot("02-replied");

  await run.send("ゆっくり書いて");
  await browser.until<Counts>("止めるボタン", COUNTS, (value) => value.stop);
  await browser.until<{ status: string; length: number }>("流れ始める", LAST_COS_LENGTH, (value) => value.length > 0);
  browser.screenshot("03-streaming");
  browser.click('[data-testid="stop"]');
  await run.status("aborted");
  const stopped = browser.eval<Counts>(COUNTS);
  run.check(
    "止めると aborted になり、止めるボタンが消える",
    !stopped.stop && stopped.notices.some((notice) => notice.status === "aborted" && notice.interrupted === ""),
    JSON.stringify(stopped.notices),
  );
  const after = await api<ConversationSummary>(state, `/api/conversations/${id}`);
  run.same("サーバーでも止まっている", { running: after.running, lastStatus: after.lastStatus }, { running: false, lastStatus: "aborted" });
  browser.screenshot("04-stopped");
  await driveModelPicker(run);
  await driveDrafts(run);
  await driveImages(run);
  run.noErrors();
  run.offline();
}

const DRAFT_KEYS = `Object.keys(localStorage).filter((key) => key.startsWith("cos.draft:")).sort()`;
// 次の文の送信だけを遅らせて、返事が来る前に続きを書けるようにする。
const SLOW_SEND = `(() => { const original = window.fetch; window.fetch = async (input, init) => { if (init?.method === "POST" && String(input).endsWith("/messages")) { window.fetch = original; await new Promise((done) => setTimeout(done, 3000)); } return original(input, init); }; return true; })()`;

async function driveDrafts(run: Run): Promise<void> {
  const { browser } = run;
  const input = '[data-testid="composer-input"]';
  const shows = async (step: string, id: string, expected: string) => {
    await browser.until<Root>(`${step}の画面`, ROOT, (root) => root?.id === id && root.loaded === "true");
    await sleep(300);
    run.same(step, browser.eval<string>(DRAFT), expected);
  };
  const go = (id: string) => browser.click(`[data-conversation-link="${id}"]`);
  const [first, second] = ["c-seed-plain", "c-seed-two-bots"];

  await run.newConversation();
  browser.fill(input, "最初の画面の書きかけ");
  go(first);
  await shows("新しい会話の下書きは、別の会話に出ない", first, "");
  browser.fill(input, "1つ目の書きかけ");
  go(second);
  await shows("1つ目の下書きは、2つ目に出ない", second, "");
  browser.fill(input, "2つ目の書きかけ");
  go(first);
  await shows("会話に戻ると、下書きが残っている", first, "1つ目の書きかけ");
  browser.screenshot("07-draft-back");
  browser.click('[data-testid="new-conversation"]');
  await shows("最初の画面に戻ると、下書きが残っている", "", "最初の画面の書きかけ");
  browser.screenshot("08-draft-home");
  browser.open(`/c/${second}`);
  await shows("読み込み直しても、下書きが残っている", second, "2つ目の書きかけ");

  browser.eval<null>(`(localStorage.setItem("cos.draft:${second}", JSON.stringify({ text: "古い書きかけ", savedAt: Date.now() - ${DRAFT_TTL_MS} })), null)`);
  browser.open(`/c/${second}`);
  await shows("期限の切れた下書きは出ない", second, "");
  run.check("期限の切れた下書きは、保存領域から消える", !browser.eval<string[]>(DRAFT_KEYS).includes(`cos.draft:${second}`));

  browser.click('[data-testid="new-conversation"]');
  await shows("送る前の最初の画面", "", "最初の画面の書きかけ");
  browser.eval<boolean>(SLOW_SEND);
  await run.sendWithEnter("下書きの確かめ");
  await sleep(300);
  browser.fill(input, "送った後の続き");
  const created = await run.createdId();
  await shows("送った後の書きかけは、出来た会話へ移る", created, "送った後の続き");
  browser.click('[data-testid="new-conversation"]');
  await shows("送った文も続きも、最初の画面に残らない", "", "");
  go(created);
  await shows("出来た会話に戻ると、続きが残っている", created, "送った後の続き");
  await run.status("done");
  await run.sendWithEnter("続きを送る");
  await run.status("done");
  go(first);
  await shows("ほかの会話の下書きは変わらない", first, "1つ目の書きかけ");
  go(created);
  await shows("送った下書きは、戻っても出ない", created, "");

  go(first);
  await shows("片付けの前", first, "1つ目の書きかけ");
  // fill で空にしても画面の状態に届かないので、キーで消す。
  browser.fill(input, "x");
  browser.focus(input);
  browser.press("End");
  browser.press("Backspace");
  run.same("キーで消して空にすると、下書きが残らない", browser.eval<string[]>(DRAFT_KEYS), []);
}

const PICKER = `(() => { const picker = document.querySelector('[data-part="model-picker"]'); if (!picker) return null; const model = picker.querySelector('[data-testid="model-select"]'); const effort = picker.querySelector('[data-testid="effort-select"]'); return { model: model.value, models: [...model.options].map((o) => o.value), effort: effort?.value ?? null, efforts: effort ? [...effort.options].map((o) => o.value) : [] }; })()`;
type Picker = { model: string; models: string[]; effort: string | null; efforts: string[] } | null;

async function driveModelPicker(run: Run): Promise<void> {
  const { browser, state } = run;
  const chosen = async () => (await api<ModelSettings>(state, "/api/models")).choice;
  const picker = (what: string, accept: (value: NonNullable<Picker>) => boolean) => browser.until<Picker>(what, PICKER, (value) => value !== null && accept(value));
  await run.newConversation();
  const first = await picker("モデルの選択が出る", () => true);
  run.same("別名のモデルが選べて、何も選んでいない", [first!.models, first!.model, first!.effort], [["", "opus", "sonnet", "haiku"], "", ""]);

  browser.select('[data-testid="model-select"]', "haiku");
  await picker("effort の無いモデル", (value) => value.effort === null);
  run.check("effort に対応しないモデルでは、effort を出さない", true);
  browser.select('[data-testid="model-select"]', "opus");
  await picker("effort が戻る", (value) => value.effort !== null);
  browser.select('[data-testid="effort-select"]', "high");
  await sleep(600);
  run.same("選んだ値がサーバーに残る", await chosen(), { model: "opus", effort: "high" });

  browser.open("/");
  const reloaded = await picker("読み込み直した後", (value) => value.model === "opus");
  run.same("読み込み直しても同じ", [reloaded!.model, reloaded!.effort], ["opus", "high"]);
  await run.send("こんにちは");
  await run.createdId();
  await run.status("done");
  const argv = readFileSync(join(RUN_DIR, "fake-claude.log"), "utf8").split("\n").filter((line) => line.includes(" cos argv ") && line.includes("--agent")).at(-1) ?? "";
  run.check("CoS の起動に、選んだモデルと effort が渡る", argv.includes('"--model=opus"') && argv.includes('"--effort=high"'), argv.slice(0, 300));
  browser.screenshot("05-model");

  const size = browser.eval<[number, number]>("[innerWidth, innerHeight]");
  browser.viewport(375, 740);
  browser.eval<null>(`(document.documentElement.classList.add("dark"), null)`);
  await sleep(600);
  const narrow = browser.eval<{ overflow: number; inside: boolean; cut: string[] }>(`({ overflow: document.documentElement.scrollWidth - innerWidth, inside: ["model-select", "effort-select", "composer-send"].every((id) => { const box = document.querySelector('[data-testid="' + id + '"]').getBoundingClientRect(); return box.left >= 0 && box.right <= innerWidth && box.width > 0; }), cut: ["model-select", "effort-select"].filter((id) => { const select = document.querySelector('[data-testid="' + id + '"]'); return select.clientWidth < 60; }) })`);
  run.same("狭い画面とダークテーマで、はみ出さない", narrow, { overflow: 0, inside: true, cut: [] });
  browser.screenshot("06-model-narrow-dark");
  browser.eval<null>(`(document.documentElement.classList.remove("dark"), null)`);
  browser.viewport(...size);

  browser.select('[data-testid="model-select"]', "");
  await picker("既定に戻す", (value) => value.model === "");
  browser.select('[data-testid="effort-select"]', "");
  await sleep(600);
  run.same("既定に戻せる", await chosen(), {});
}

async function driveDelegation(run: Run): Promise<void> {
  const { browser, state } = run;
  const seed = "c-seed-two-bots";
  await run.openConversation(seed);
  const log = readLog(state, seed);
  const started = log.filter((event) => event.kind === "job_started");
  run.same("会話の中に稼働のカードは無い", browser.eval<number>(CARDS_IN_CHAT), 0);
  run.same("終わった会話では、アクティビティは閉じていて開くボタンがある", browser.eval<Bar>(BAR), { count: 0, expanded: "false", open: false, bots: {} });
  run.openActivity();
  run.same("開くと出る", browser.eval<Bar>(BAR).open, true);
  run.same("新しい仕事が上に並ぶ", browser.eval<string[]>(`[...document.querySelectorAll('[data-part="job-list"] > [data-job-id]')].map((e) => e.dataset.jobId)`), started.map((event) => event.jobId).reverse());
  run.same("終わったカードは閉じて短くまとまる", browser.eval<string[][]>(`[...document.querySelectorAll("[data-job-id]")].map((e) => [...e.querySelectorAll("[data-part]")].map((p) => p.dataset.part))`), started.map(() => []));
  run.openCards();
  const cards = browser.eval<Card[]>(CARDS);
  const recorded = jobStatuses(log);
  run.same(
    "job_started ごとに1枚のカード",
    cards.map((card) => [card.id, card.bot, card.status]),
    started.map((event) => [event.jobId, event.botId, recorded.get(event.jobId)]),
  );
  run.check(
    "カードに依頼文、bot の会話、報告がある",
    cards.every((card) => JSON.stringify(card.parts) === JSON.stringify(["prompt", "transcript", "reply"])),
    JSON.stringify(cards.map((card) => card.parts)),
  );
  run.same(
    "道具の呼び出しの数が記録と同じ",
    cards.map((card) => card.tools),
    started.map((job) => log.filter((event) => event.kind === "tool_call" && event.jobId === job.jobId).length),
  );
  const first = started[0]!;
  browser.click(`[data-job-id="${first.jobId}"] [data-part="prompt"] > summary`);
  const prompt = browser.eval<string>(`document.querySelector('[data-job-id="${first.jobId}"] [data-part="prompt"] pre').textContent`);
  run.same("開いた依頼文が、渡した全文と同じ", prompt, first.prompt);
  browser.click(`[data-job-id="${first.jobId}"] [data-part="transcript"] > summary`);
  const opened = browser.eval<{ transcript: boolean; reply: number }>(
    `({ transcript: document.querySelector('[data-job-id="${first.jobId}"] [data-part="transcript"]').open, reply: document.querySelector('[data-job-id="${first.jobId}"] [data-part="reply"][open] .aui-md')?.textContent.length ?? 0 })`,
  );
  run.check("bot の会話と報告が開ける", opened.transcript && opened.reply > 0, JSON.stringify(opened));
  browser.screenshot("01-record");

  const listed = await api<ConversationSummary[]>(state, "/api/conversations");
  const real = listed.find((conversation) => {
    if (conversation.id.startsWith("c-seed-")) return false;
    const events = readLog(state, conversation.id);
    if (events.some((event) => event.kind === "job_started" && event.parentJobId)) return false;
    const secondStart = events.filter((event) => event.kind === "job_started")[1];
    const firstFinish = events.find((event) => event.kind === "job_finished");
    return secondStart !== undefined && firstFinish !== undefined && secondStart.seq < firstFinish.seq;
  });
  if (real) {
    await run.openConversation(real.id);
    const realJobs = readLog(state, real.id).filter((event) => event.kind === "job_started");
    run.same(
      "本物の記録でも、同時の委譲が1枚ずつ出る",
      browser.eval<Card[]>(CARDS).map((card) => [card.id, card.bot]),
      realJobs.map((event) => [event.jobId, event.botId]),
    );
    browser.screenshot("02-real-record");
  } else {
    console.log("SKIP delegation / 本物の記録（同時の委譲がある会話が写しに無い）");
  }

  await run.newConversation();
  await run.send("同時に2件頼む。文字数と逆順");
  const both = await browser.until<Card[]>(
    "2枚とも動いていて、どちらにも bot の動きが届く",
    CARDS,
    (value) => value.length === 2 && value.every((card) => card.status === "running" && card.steps > 0),
    30_000,
  );
  const id = await run.createdId();
  run.check("同時の2枚が、両方とも running のまま動く", true, JSON.stringify(both.map((card) => [card.bot, card.status, card.steps])));
  run.check("閉じたままのカードに、bot がいましていることが出る", both.every((card) => card.live > 0), JSON.stringify(both.map((card) => [card.bot, card.live])));
  const working = await browser.until<Bar>("右のバーに動いている bot のカードが出る", BAR, (value) => value.open && both.every((card) => value.bots[card.bot] === 1), 5000);
  run.check("右のバーで、動いている bot が分かる", true, JSON.stringify(working));
  run.same(
    "右のバーの見出しの下は、仕事のカードの一覧だけ",
    browser.eval<string[]>(`[...document.querySelectorAll('[data-part="bot-bar-scroll"] > * > *')].map((e) => e.dataset.part)`),
    ["job-list"],
  );
  run.same("動いている間も、会話の中に稼働のカードは無い", browser.eval<number>(CARDS_IN_CHAT), 0);
  await run.status("done");
  const beside = browser.eval<{ stop: boolean; stopAll: boolean; ready: boolean; activity: boolean; root: Root }>(
    `({ stop: document.querySelector('[data-testid="stop"]') !== null, stopAll: document.querySelector('[data-testid="stop-all"]') !== null, ready: !document.querySelector('[data-testid="composer-input"]').disabled, activity: document.querySelector('[data-part="run-activity"]') !== null, root: ${ROOT} })`,
  );
  run.same(
    "CoS の返事が終わり bot だけが動く間は、返事中の表示が無く、全部止める操作が出る",
    { ...beside, root: [beside.root?.status, beside.root?.runningJobs] },
    { stop: false, stopAll: true, ready: true, activity: false, root: ["done", 2] },
  );
  browser.screenshot("03-two-running");
  await run.settled();
  const after = await browser.until<Bar>("動いている bot のカードが無くなる", BAR, (value) => value.count === 0 && Object.keys(value.bots).length === 0, 5000);
  run.check("終わっても、開いていたアクティビティは開いたまま", after.open, JSON.stringify(after));
  browser.click(TOGGLE_BAR);
  run.same("閉じられる", browser.eval<Bar>(BAR).open, false);
  browser.click(TOGGLE_BAR);
  run.same("開き直せる", browser.eval<Bar>(BAR).open, true);
  const finished = browser.eval<Card[]>(CARDS);
  const liveStatuses = jobStatuses(readLog(state, id));
  run.same(
    "終わると2枚とも done",
    finished.map((card) => [card.id, card.status, liveStatuses.get(card.id)]),
    both.map((card) => [card.id, "done", "done"]),
  );
  const woken = browser.eval<Counts>(COUNTS);
  run.check("話しかけなくても、報告を受けた CoS の返事が後ろに付く", woken.users === 1 && woken.cos >= 2 && browser.eval<{ length: number }>(LAST_COS_LENGTH).length > 0, JSON.stringify([woken.users, woken.cos]));
  browser.screenshot("04-two-done");

  await run.newConversation();
  await run.send("マネージャーに頼む。文字数と逆順");
  const NESTED = `[...document.querySelectorAll("[data-job-id] [data-job-id]")].map((e) => [e.dataset.botId, e.dataset.jobStatus, e.parentElement.closest("[data-job-id]").dataset.botId])`;
  const nested = await browser.until<string[][]>("ワーカーが2体とも動く", NESTED, (value) => value.length === 2 && value.every(([, status]) => status === "running"), 30_000);
  run.same("動いているワーカーが、マネージャーのカードの中に出る", nested.map(([bot, , parent]) => [bot, parent]), [["count-worker", "counter-manager"], ["reverse-worker", "counter-manager"]]);
  run.same("ワーカーのカードは、マネージャーと同じ部品", browser.eval<string[]>(`[...document.querySelectorAll("[data-job-id]")].map((e) => e.dataset.slot)`), ["task-card", "task-card", "task-card"]);
  browser.screenshot("06-nested-running");
  await run.settled();
  run.same("終わると、外に出るカードはマネージャーの1枚", browser.eval<string[]>(`[...document.querySelectorAll("[data-job-id]")].map((e) => e.dataset.botId)`), ["counter-manager"]);
  run.openCards();
  browser.click('[data-bot-id="counter-manager"] > [data-slot="task-card-transcript"] > [data-part="transcript"] > summary');
  run.same("開くと、bot の会話の中にワーカーのカードがある", browser.eval<string[][]>(NESTED), [["count-worker", "done", "counter-manager"], ["reverse-worker", "done", "counter-manager"]]);
  browser.screenshot("07-nested-done");

  const managed = browser.eval<Root>(ROOT)!.id;
  const worker = readLog(state, managed).find((event) => event.kind === "job_started" && event.botId === "reverse-worker");
  if (worker?.kind !== "job_started") throw new Error("ワーカーの記録が無い");
  browser.open("/");
  browser.open(`/c/${managed}#job-${worker.jobId}`);
  const deep = await browser.until<Focused>("終わったワーカーへのリンク", FOCUSED(worker.jobId), (value) => value.focused && value.visible, 10_000);
  run.check("#job- のリンクで、アクティビティが開き、閉じた親の中の仕事まで見える", browser.eval<Bar>(BAR).open, JSON.stringify(deep));
  browser.screenshot("08-linked");

  const size = browser.eval<[number, number]>("[innerWidth, innerHeight]");
  browser.viewport(390, 700, 2);
  await sleep(400);
  const layout = browser.eval<{ inside: boolean; clearOfComposer: boolean; overflow: number }>(BAR_LAYOUT);
  run.check("幅390pxでカードを開いても、画面に収まり入力欄を塞がない", layout.inside && layout.clearOfComposer && layout.overflow <= 0, JSON.stringify(layout));
  const spill = browser.eval<number>(`(() => { const scroll = document.querySelector('[data-part="bot-bar-scroll"]'); return scroll.scrollWidth - scroll.clientWidth; })()`);
  run.check("カードが横にはみ出さない", spill <= 0, String(spill));
  browser.screenshot("09-linked-narrow");
  browser.click(TOGGLE_BAR);
  run.same("リンクで開いた後も閉じられる", browser.eval<Bar>(BAR).open, false);
  browser.viewport(...size);
  // 幅を戻すと左のサイドバーが動くので、落ち着いてから次を打つ。
  await sleep(600);

  await run.send("bot が止められる依頼");
  await browser.until<number>("止められた呼び出し", `document.querySelectorAll('[data-tool-name="mcp__cos__start_bot"][data-tool-state="error"]').length`, (count) => count === 1, 30_000);
  await run.settled();
  run.check("立てるのを止められた bot は、カードにならず、失敗した操作として出る", true);

  await run.send("失敗する bot に頼む");
  await browser.until<Card[]>("失敗したカード", CARDS, (value) => value.some((card) => card.status === "error"), 30_000);
  await run.settled();
  const failed = browser.eval<{ open: boolean; length: number }>(
    `(() => { const reply = document.querySelector('[data-job-status="error"] [data-part="reply"]'); return { open: reply?.open === true, length: reply?.querySelector(".aui-md")?.textContent.length ?? 0 }; })()`,
  );
  run.check("失敗した委譲は error で、返ってきたものが開いて見える", failed.open && failed.length > 0, JSON.stringify(failed));
  browser.screenshot("05-failed");
  await driveNested(run);
  run.noErrors();
  run.offline();
}

// カードの入れ子。深さは、外側にあるカードの数。
const TREE = `[...document.querySelectorAll('[data-part="job-list"] [data-job-id]')].map((e) => {
  let depth = 0;
  for (let up = e.parentElement.closest("[data-job-id]"); up; up = up.parentElement.closest("[data-job-id]")) depth++;
  const header = e.querySelector(':scope > [data-slot="task-card-header"] > button');
  const own = (selector) => [...e.querySelectorAll(selector)].filter((node) => node.closest("[data-job-id]") === e);
  return { bot: e.dataset.botId, depth, status: e.dataset.jobStatus, elapsed: /\\d+(秒|分)/.test(header.textContent), live: own('[data-part="live"] li').map((li) => li.textContent), tools: own("[data-tool-id]").map((node) => node.dataset.toolName), messages: own('[data-part="job-message"]').length, width: Math.round(e.getBoundingClientRect().width) };
})`;
type Node = { bot: string; depth: number; status: string; elapsed: boolean; live: string[]; tools: string[]; messages: number; width: number };
// 横にはみ出す所と、1行で切れた所。
const SQUEEZED = `({ spill: (() => { const scroll = document.querySelector('[data-part="bot-bar-scroll"]'); return scroll.scrollWidth - scroll.clientWidth; })(), cut: [...document.querySelectorAll('[data-part="live"] :is(p, li, span), [data-slot="task-card-header"] > button span.block')].filter((node) => node.clientWidth > 0 && getComputedStyle(node).textOverflow === "ellipsis" && node.scrollWidth > node.clientWidth).length })`;
const FAMILY: Array<[string, number]> = [["deep-director", 0], ["deep-manager", 1], ["deep-worker", 2]];

async function driveNested(run: Run): Promise<void> {
  const { browser, state } = run;
  const size = browser.eval<[number, number]>("[innerWidth, innerHeight]");
  const look = async (name: string) => {
    for (const [width, height, label] of [[size[0], size[1], "wide"], [390, 700, "narrow"]] as const) {
      browser.viewport(width, height, label === "narrow" ? 2 : 1);
      await sleep(400);
      const squeezed = browser.eval<{ spill: number; cut: number }>(SQUEEZED);
      const layout = browser.eval<{ inside: boolean; clearOfComposer: boolean; overflow: number }>(BAR_LAYOUT);
      run.check(`${name}（${label}）: はみ出さず、切れた行が無く、入力欄を塞がない`, squeezed.spill <= 0 && squeezed.cut === 0 && layout.inside && layout.clearOfComposer, JSON.stringify({ squeezed, layout }));
      browser.screenshot(`10-nested3-${name}-${label}`);
    }
    browser.viewport(...size);
    await sleep(400);
  };
  const shape = (nodes: Node[]) => nodes.map((node) => [node.bot, node.depth]);
  // 上の段から、カードと「botの会話」を開く。開いている所は押さない。
  const openFamily = () => {
    for (const [bot] of FAMILY) {
      const card = `[data-bot-id="${bot}"]`;
      if (!browser.eval<boolean>(`document.querySelector('${card} > [data-slot="task-card-header"] > button').getAttribute("aria-expanded") === "true"`)) browser.click(`${card} > [data-slot="task-card-header"] > button`);
      const transcript = `${card} > [data-slot="task-card-transcript"] > [data-part="transcript"]`;
      if (!browser.eval<boolean>(`document.querySelector('${transcript}').open`)) browser.click(`${transcript} > summary`);
    }
  };

  await run.newConversation();
  await run.send("三段で頼む");
  const id = await run.createdId();
  const closed = await browser.until<Node[]>(
    "3段とも実行中で、末端に操作と追加の指示が届く",
    TREE,
    (nodes) => nodes.length === 3 && nodes.every((node) => node.status === "running") && nodes[2]!.live.some((line) => line.includes("追加の指示")) && nodes[2]!.live.some((line) => line.includes("printf")),
    30_000,
  );
  run.same("実行中の畳んだカードに、親子と孫がそのまま入れ子で出る", shape(closed), FAMILY);
  run.check("どの段にも経過時間が出て、末端には直近の動きが出る", closed.every((node) => node.elapsed) && closed[2]!.live.length > 0, JSON.stringify(closed));
  run.same("入れ子が動いていても、会話の中にカードは無い", browser.eval<number>(CARDS_IN_CHAT), 0);
  await look("running-closed");

  // 上から順に開く。開くと下の段は「botの会話」の中に出る。
  for (const bot of FAMILY.map(([name]) => name)) browser.click(`[data-bot-id="${bot}"] > [data-slot="task-card-header"] > button`);
  const opened = browser.eval<Node[]>(TREE);
  run.same("実行中に開いても、3段が入れ子で出る", shape(opened), FAMILY);
  run.check("末端の会話に、ファイルの作成、コマンド、追加の指示が出る", opened[2]!.tools.includes("Write") && opened[2]!.tools.includes("Bash") && opened[2]!.messages === 1, JSON.stringify(opened[2]));
  await look("running-open");

  await run.settled(150_000);
  const log = readLog(state, id);
  // 終わると「botの会話」は閉じた状態に戻る（チャットにあったときと同じ）ので、開き直す。
  openFamily();
  const done = browser.eval<Node[]>(TREE);
  run.same("終わった後に開くと、3段が done で出る", done.map((node) => [node.bot, node.depth, node.status]), FAMILY.map(([bot, depth]) => [bot, depth, "done"]));
  const worker = log.find((event) => event.kind === "job_started" && event.botId === "deep-worker");
  run.same("末端の操作の数が記録と同じ", done[2]!.tools.length, log.filter((event) => event.kind === "tool_call" && worker?.kind === "job_started" && event.jobId === worker.jobId).length);
  run.check("終わった後も、経過時間と追加の指示が出る", done.every((node) => node.elapsed) && done[2]!.messages === 1, JSON.stringify(done.map((node) => [node.elapsed, node.messages])));
  await look("done-open");

  await run.openConversation(id);
  run.openActivity();
  run.same("開き直した終了後の畳んだカードは、いちばん上の1枚", shape(browser.eval<Node[]>(TREE)), FAMILY.slice(0, 1));
  await look("done-closed");
  openFamily();
  run.same("開くと、3段が入れ子で出る", shape(browser.eval<Node[]>(TREE)), FAMILY);
}

async function driveLimits(run: Run): Promise<void> {
  const { browser, state } = run;
  const serverBefore = await api<ServerState>(state, "/api/state");

  for (const status of ["timeout", "max_turns", "error", "aborted"] as const) {
    await run.openConversation(`c-seed-${status.replace("_", "-")}`);
    const root = browser.eval<Root>(ROOT);
    const counts = browser.eval<Counts>(COUNTS);
    run.same(`${status} が状態と表示に出る`, { status: root?.status, notice: counts.notices.at(-1)?.status }, { status, notice: status });
    const stopped = jobStatuses(readLog(state, `c-seed-${status.replace("_", "-")}`));
    if (stopped.size > 0) {
      run.same(
        `${status} で閉じた委譲のカードも同じ状態`,
        browser.eval<Card[]>(CARDS).map((card) => [card.id, card.status]),
        [...stopped.entries()],
      );
    }
    browser.screenshot(`01-${status}`);
  }

  await run.openConversation("c-seed-interrupted");
  await browser.until<Root>("途中で終わった記録が aborted になる", ROOT, (root) => root?.status === "aborted", 30_000);
  const cut = browser.eval<Counts>(COUNTS);
  const cutCards = browser.eval<Card[]>(CARDS);
  run.check(
    "途中で終わった記録は aborted で、止めるボタンを出さない",
    !cut.stop && cut.notices.at(-1)?.interrupted === "true" && cutCards.every((card) => card.status === "aborted"),
    JSON.stringify({ notices: cut.notices, cards: cutCards.map((card) => card.status) }),
  );
  browser.screenshot("02-interrupted");

  // サーバーは、開いた会話の途中の返事を閉じる。閉じられないのは、控えが欠け、Claude Code の記録も読めないときだけ。
  const openRecord = "c-seed-open-record";
  writeSeed(state.home, { ...buildSeeds(FIXTURES).find((seed) => seed.id === "c-seed-interrupted")!, id: openRecord });
  const record = join(state.home, "conversations", `${openRecord}.json`);
  const unreadable = crypto.randomUUID();
  writeFileSync(record, JSON.stringify({ ...(JSON.parse(readFileSync(record, "utf8")) as object), sessionId: unreadable }));
  appendFileSync(`${record}l`, "{\n");
  mkdirSync(join(CLAUDE_DIR, "projects", "unreadable"), { recursive: true });
  writeFileSync(join(CLAUDE_DIR, "projects", "unreadable", `${unreadable}.jsonl`), "");
  const summaryPath = `/api/conversations/${openRecord}`;
  browser.abortRequests(summaryPath);
  try {
    await run.openConversation(openRecord);
    await sleep(1500);
    run.same("動いているかの確認が届かない間は、中断と決めつけない", browser.eval<Root>(ROOT)?.status, "running");
  } finally {
    browser.restoreRequests();
  }
  const recovered = await browser.until<Root>("確認が届くと中断になる", ROOT, (root) => root?.status === "aborted", 30_000);
  run.same("確認の通信が1回落ちても、届いた後に中断になる", [recovered?.status, browser.eval<Counts>(COUNTS).notices.at(-1)?.interrupted], ["aborted", "true"]);

  await run.openConversation("c-seed-usage-limit");
  const seedLimit = readLog(state, "c-seed-usage-limit").find((event) => event.kind === "run_finished");
  const limited = browser.eval<Counts>(COUNTS);
  const seedResets = seedLimit?.kind === "run_finished" ? seedLimit.limit?.resetsAt : undefined;
  run.same(
    "記録の利用上限が、戻る時刻つきで1つ出る",
    limited.banners.map((banner) => [banner.resetsAt, banner.expired, banner.source]),
    [[String(seedResets), String(seedResets !== undefined && seedResets * 1000 <= Date.now()), "conversation"]],
  );
  run.same("利用上限の状態", browser.eval<Root>(ROOT)?.status, "usage_limit");
  browser.screenshot("03-usage-limit-record");

  if (serverBefore.limit === undefined) {
    await run.openConversation("c-seed-plain");
    const plain = browser.eval<Counts>(COUNTS);
    run.same("普通に終わった会話には何も出ない", { notices: plain.notices.length, banners: plain.banners.length }, { notices: 0, banners: 0 });
  } else {
    console.log("SKIP limits / 普通に終わった会話（このサーバーは前の drive で利用上限に当たっている）");
  }

  await run.newConversation();
  await run.send("上限に当たる依頼");
  await run.status("usage_limit");
  const serverAfter = await api<ServerState>(state, "/api/state");
  const live = browser.eval<Counts>(COUNTS);
  run.same(
    "送って利用上限に当たると、サーバーの戻る時刻が出る",
    live.banners.map((banner) => [banner.resetsAt, banner.expired]),
    [[String(serverAfter.limit?.resetsAt), "false"]],
  );
  browser.screenshot("04-usage-limit-live");
  browser.open("/bots");
  const onBots = await browser.until<Counts>("bot の画面の利用上限", COUNTS, (value) => value.banners.length === 1);
  run.same("会話の外でも利用上限が出る", onBots.banners[0]?.source, "server");
  run.noErrors();
  run.offline();
}

// 画面の並びの期待。画面の並べ替えの関数は読まずに、ここで別に書く。
function expectedOrder(bots: BotSummary[]): BotSummary[] {
  const byName = (a: BotSummary, b: BotSummary) => a.name.localeCompare(b.name);
  const others = bots.filter((bot) => !bot.entrance);
  const used = others.filter((bot) => bot.loadable && bot.lastJobAt);
  return [
    ...bots.filter((bot) => bot.entrance).sort(byName),
    ...used.sort((a, b) => b.lastJobAt!.localeCompare(a.lastJobAt!) || byName(a, b)),
    ...others.filter((bot) => !used.includes(bot)).sort(byName),
  ];
}

const callableOrder = async (state: State) =>
  expectedOrder(await api<BotSummary[]>(state, "/api/bots"))
    .filter((bot) => bot.loadable && !bot.entrance)
    .map((bot) => bot.name);
const LIST_NAMES = `[...document.querySelectorAll('[data-bot-name][data-loadable="true"][data-entrance="false"]')].map((e) => e.dataset.botName)`;
// 画面を読み込み直さずに、使った bot が上へ移ることを見る。
async function driveBotOrderUpdate(run: Run): Promise<void> {
  const { browser, state } = run;
  browser.open("/");
  await browser.until<Root>("新しい会話の画面", ROOT, (root) => root?.id === "" && root.loaded === "true");
  const before = await callableOrder(state);
  run.same("新しい会話の画面に、bot の一覧も bot へのリンクも無い", browser.eval<number>(`document.querySelectorAll('[data-conversation-id] :is([data-part="welcome-bots"], [data-welcome-bot], a[href^="/bots"])').length`), 0);
  browser.screenshot("07-welcome");

  const sentAt = new Date().toISOString();
  await run.send("マネージャーに任せて、文字数と逆順を調べて");
  await run.createdId();
  await run.settled();
  const bots = await api<BotSummary[]>(state, "/api/bots");
  const used = ["count-worker", "counter-manager", "reverse-worker"];
  run.same("使った bot の最後の仕事が、送った後の時刻になる", bots.filter((bot) => (bot.lastJobAt ?? "") >= sentAt).map((bot) => bot.name).sort(), used);
  const after = await callableOrder(state);
  // 読み込み直すと並びの更新を確かめられないので、戻る・進むと同じ popstate で画面の中のまま移る。
  browser.eval(`(history.pushState(null, "", "/bots"), dispatchEvent(new PopStateEvent("popstate")), true)`);
  await browser.until<string[]>("一覧の並びの更新", LIST_NAMES, (names) => JSON.stringify(names) === JSON.stringify(after), 25_000);
  run.same("使った後、一覧の上に使った bot が並ぶ", browser.eval<string[]>(LIST_NAMES).slice(0, used.length).sort(), used);
  run.check("並びの変化", true, `前 ${before.join(", ")} / 後 ${after.join(", ")}`);
  browser.screenshot("08-list-updated");
}

type Row = { name: string; loadable: string; entrance: string; jobs: string; memory: string; reason: number; origin: string; access: string; missing: string | null; clash: string | null; notice: string };

async function driveSidebar(run: Run): Promise<void> {
  const { browser } = run;
  const look = () =>
    browser.eval<{ bots: number; links: number; footers: number; gap: number }>(`(() => {
      const content = document.querySelector('[data-sidebar="content"]');
      const sidebar = content.closest('[data-sidebar="sidebar"]');
      return { bots: document.querySelectorAll('[data-slot="sidebar"] [data-bot-name], [data-part="bot-bar"] [data-job-id]').length, links: sidebar.querySelectorAll('a[href^="/bots"]').length, footers: sidebar.querySelectorAll('[data-sidebar="footer"]').length, gap: Math.round(sidebar.getBoundingClientRect().bottom - content.getBoundingClientRect().bottom) };
    })()`);
  const bare = (seen: ReturnType<typeof look>) => seen.bots === 0 && seen.links === 0 && seen.footers === 0 && seen.gap === 0;
  browser.open("/");
  await browser.until<number>("会話の一覧", `document.querySelectorAll("[data-conversation-link]").length`, (count) => count > 0);
  const tall = look();
  run.check("左のサイドバーに bot の一覧もリンクも無く、会話の一覧が下端まで届く", bare(tall), JSON.stringify(tall));
  run.same("動いている bot がいないときは、右のバーも開くボタンも出ない", browser.eval<Bar>(BAR), { count: null, expanded: null, open: false, bots: {} });
  browser.screenshot("04-sidebar");

  browser.viewport(1440, 480);
  const low = look();
  run.check("低い画面でも、会話の一覧が下端まで届く", bare(low), JSON.stringify(low));
  browser.screenshot("06-sidebar-low");
  browser.viewport(1440, 900);

  browser.open("/bots");
}

async function driveClash(run: Run): Promise<void> {
  const { browser, state } = run;
  const twin = join(state.agentsRoot, ".claude", "agents", "local", "twin.md");
  writeFileSync(twin, "---\nname: char-counter\ndescription: 標準の bot と名前が重なる、検証用の定義\ntools: Read\n---\n");
  try {
    browser.open("/bots");
    const rows = await browser.until<{ name: string; reason: number }[]>(
      "名前の重なりが一覧に出る",
      `[...document.querySelectorAll('[data-clash="true"]')].map((e) => ({ name: e.dataset.botName, reason: e.querySelector('[data-part="clash"]')?.textContent.length ?? 0 }))`,
      (found) => found.length > 0,
    );
    run.check("重なった2つの定義に理由が出る", rows.length === 2 && rows.every((row) => row.name === "char-counter" && row.reason > 0), JSON.stringify(rows));
    browser.screenshot("09-clash");
    await run.newConversation();
    await run.send("重なったままの依頼");
    const id = await run.createdId();
    await browser.until<Root>("重なったままの1通が終わる", ROOT, (root) => root !== null && root.status !== "running" && root.status !== null);
    const last = readLog(state, id).findLast((event) => event.kind === "run_finished");
    run.check("重なっている間は、依頼を始めずにファイルの名前を出す", last?.kind === "run_finished" && last.status === "error" && (last.detail ?? "").includes("local/twin.md"), JSON.stringify(last));
  } finally {
    rmSync(twin);
  }
}

async function driveBots(run: Run): Promise<void> {
  const { browser, state } = run;
  await driveSidebar(run);
  await browser.until<number>("bot の一覧", `document.querySelectorAll("[data-bot-name]").length`, (count) => count > 0);
  await sleep(400);
  const bots = await api<BotSummary[]>(state, "/api/bots");
  const rows = browser.eval<Row[]>(
    `[...document.querySelectorAll("[data-bot-name]")].map((e) => ({ name: e.dataset.botName, loadable: e.dataset.loadable, entrance: e.dataset.entrance, jobs: e.dataset.jobCount, memory: e.dataset.memoryFileCount, reason: e.querySelector('[data-part="skip-reason"]')?.textContent.length ?? 0, origin: e.dataset.origin, access: e.dataset.access, missing: e.dataset.missingAccess ?? null, clash: e.dataset.clash ?? null, notice: e.querySelector('[data-part="missing-access"]')?.textContent ?? "" }))`,
  );
  run.same(
    "一覧の行が API と同じで、最近使った順に並ぶ",
    rows.map((row) => [row.name, row.loadable, row.entrance, row.jobs, row.memory]),
    expectedOrder(bots).map((bot) => [bot.name, String(bot.loadable), String(bot.entrance), String(bot.jobCount), String(bot.memoryFileCount)]),
  );
  run.same("入口は1体", rows.filter((row) => row.entrance === "true").map((row) => row.name), ["cos"]);
  const skipped = rows.filter((row) => row.loadable === "false");
  run.check("読み込まれない定義に理由が出る", skipped.length > 0 && skipped.every((row) => row.reason > 0), JSON.stringify(skipped));
  run.same(
    "標準と追加の印と権限が API と同じ",
    rows.map((row) => [row.name, row.origin, row.access, row.missing]),
    expectedOrder(bots).map((bot) => [bot.name, bot.origin, bot.access, bot.missingAccess ?? null]),
  );
  const extra = rows.find((row) => row.origin === "local");
  run.check("許していない追加の bot に、要る権限が出る", extra?.access === "none" && extra.missing === "write" && extra.notice.includes(`bots.${extra.name}.access`), JSON.stringify(extra));
  browser.screenshot("01-list");

  const target = bots.find((bot) => bot.jobCount > 0 && bot.memoryFileCount > 0);
  if (!target) {
    run.check("仕事と記憶のある bot がいる", false, "seed の前提が崩れている");
    return;
  }
  browser.click(`[data-bot-name="${target.name}"] a`);
  await browser.until<boolean>("bot の詳細", `document.querySelector('[data-part="definition"]') !== null`, (found) => found);
  const detail = await api<BotDetail>(state, `/api/bots/${encodeURIComponent(target.name)}`);
  const shown = browser.eval<{ definition: string; memory: string[]; jobs: string[] }>(
    `({ definition: document.querySelector('[data-part="definition"]').textContent, memory: [...document.querySelectorAll("[data-memory-file]")].map((e) => e.dataset.memoryFile), jobs: [...document.querySelectorAll('[data-part="jobs"] [data-job-id]')].map((e) => e.dataset.jobId) })`,
  );
  run.same("定義の原文が API と同じ", shown.definition, detail.definition);
  run.same("記憶のファイルが API と同じ", shown.memory, detail.memory.map((file) => file.file));
  run.same("過去の仕事が API と同じ", shown.jobs, detail.jobs.map((job) => job.jobId));
  await sleep(700);
  browser.screenshot("02-detail");

  const job = detail.jobs[0]!;
  browser.click(`[data-part="jobs"] [data-job-id="${job.jobId}"] a`);
  await browser.until<Root>("元の会話", ROOT, (root) => root?.id === job.conversationId && root.loaded === "true");
  const landed = await browser.until<Focused>("仕事のカードへ移る", FOCUSED(job.jobId), (value) => value.focused && value.visible);
  run.same("仕事から元の会話のカードへ飛べる", landed, { focused: true, visible: true, hash: `#job-${job.jobId}` });
  browser.screenshot("03-jump");
  await driveBotOrderUpdate(run);
  await driveClash(run);
  run.noErrors();
  run.offline();
}

const RINGS = `(() => {
  const countIn = (root) => { const ring = root?.querySelector('[data-part="running-ring"]'); return ring ? Number(ring.dataset.runningCount) : null; };
  return {
    open: document.querySelector("[data-conversation-id]")?.dataset.conversationId ?? "",
    rows: Object.fromEntries([...document.querySelectorAll("[data-conversation-link]")].map((e) => [e.dataset.conversationLink, countIn(e)]).filter(([, count]) => count !== null)),
    heading: ${BAR}.count,
    bar: ${BAR}.open,
    bots: ${BAR}.bots,
  };
})()`;
const WATCH_RINGS = `(() => {
  const read = () => ${RINGS};
  window.__rings = [];
  const push = () => { if (!document.querySelector("[data-conversation-link]")) return; const now = read(); if (JSON.stringify(now) !== JSON.stringify(window.__rings.at(-1))) window.__rings.push(now); };
  push();
  new MutationObserver(push).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-running-count", "data-running-jobs", "data-job-status", "data-conversation-id", "aria-expanded"] });
  return true;
})()`;
const RING_LOOK = `(() => {
  const ring = document.querySelector('[data-conversation-link] [data-part="running-ring"]');
  const row = ring.closest("[data-conversation-link]").getBoundingClientRect();
  const box = ring.getBoundingClientRect();
  const digits = ring.querySelector("span[aria-hidden]")?.getBoundingClientRect();
  return { row: row.height, ring: [box.width, box.height], digits: digits?.width ?? 0, animation: getComputedStyle(ring.querySelector("svg")).animationName };
})()`;
type Rings = { open: string; rows: Record<string, number>; heading: number | null; bar: boolean; bots: Record<string, number> };
type RingLook = { row: number; ring: [number, number]; digits: number; animation: string };

async function driveRunning(run: Run): Promise<void> {
  const { browser } = run;
  const quiet = (rings: Rings) => rings.heading === null && !rings.bar && Object.keys(rings.bots).length === 0;
  const busy = (rings: Rings) => (rings.heading ?? 0) > 0;
  // 切り替えた直後は色が移り変わる途中なので、落ち着いてから撮る。
  const shoot = async (name: string) => {
    browser.screenshot(`${name}-light`);
    browser.eval(`document.documentElement.classList.toggle("dark", true)`);
    await sleep(400);
    browser.screenshot(`${name}-dark`);
    browser.eval(`document.documentElement.classList.toggle("dark", false)`);
    await sleep(400);
  };
  browser.viewport(1440, 900, 3);
  browser.open("/");
  await browser.until<boolean>("入力欄が使える", COMPOSER_READY, (ready) => ready);
  browser.eval(WATCH_RINGS);

  await run.send("大勢に頼む");
  const crowd = await run.createdId();
  const thinking = await browser.until<Rings>("CoS だけが考えている間の輪", RINGS, (value) => value.rows[crowd] === 0, 5000);
  run.check("bot を呼ぶ前は、行に数字なしの輪が出て、右のバーもボタンも出ない", quiet(thinking), JSON.stringify(thinking));
  await shoot("01-thinking");
  const first = await browser.until<Rings>("1桁の数", RINGS, (value) => (value.rows[crowd] ?? 0) >= 1 && busy(value));
  run.check("0体から1体になると、右のバーが開く", first.bar, JSON.stringify(first));
  await shoot("02-one-digit-open");
  browser.click(TOGGLE_BAR);
  const closed = browser.eval<Rings>(RINGS);
  run.check("12体になる前に畳む", !closed.bar && closed.heading !== null && closed.heading < 12, JSON.stringify(closed));

  const full = await browser.until<Rings>("12体が動く", RINGS, (value) => value.rows[crowd] === 12, 20_000);
  run.check("畳んだまま増えても開き直さず、ボタンには開いている会話の数が出る", !full.bar && full.heading === 12, JSON.stringify(full));
  await shoot("03-two-digits-closed");
  browser.click(TOGGLE_BAR);
  run.same("開くと、同じ bot が何体動いているかがバーのカードで分かる", browser.eval<Rings>(RINGS).bots, { "char-counter": 12 });
  await shoot("04-two-digits-open");
  for (const [width, height, name] of [[900, 800, "middle"], [390, 700, "narrow"]] as const) {
    browser.viewport(width, height, 2);
    await sleep(400);
    const layout = browser.eval<{ inside: boolean; clearOfComposer: boolean; overflow: number }>(BAR_LAYOUT);
    run.check(`幅${width}pxでも、バーが画面に収まり入力欄を塞がない`, layout.inside && layout.clearOfComposer && layout.overflow <= 0, JSON.stringify(layout));
    await shoot(`04-${name}-open`);
    browser.click(TOGGLE_BAR);
    run.same(`幅${width}pxでも畳める`, browser.eval<Bar>(BAR).open, false);
    await shoot(`04-${name}-closed`);
    browser.click(TOGGLE_BAR);
  }
  browser.viewport(1440, 900, 3);
  await sleep(400);
  const look = browser.eval<RingLook>(RING_LOOK);
  run.check("行の高さは32pxのままで、2桁の数字が輪の内側に収まる", look.row === 32 && look.ring[1] === 22 && look.digits > 0 && look.digits <= 18, JSON.stringify(look));
  browser.reducedMotion(true);
  run.same("動きを減らす設定では回らない", browser.eval<RingLook>(RING_LOOK).animation, "none");
  browser.reducedMotion(false);
  run.same("ふだんは回る", browser.eval<RingLook>(RING_LOOK).animation, "spin");

  await run.newConversation();
  const home = browser.eval<Rings>(RINGS);
  run.check("会話を開いていないときは、右のバーもボタンも出ず、一覧の行だけに数が出る", quiet(home) && home.rows[crowd] === 12, JSON.stringify(home));
  await run.send("ゆっくり書いて");
  const slow = await run.createdId();
  const other = await browser.until<Rings>("2つの会話が動く", RINGS, (value) => value.rows[slow] === 0 && value.open === slow, 5000);
  run.check("別の会話で動いている bot は、開いている会話のバーに出ない", quiet(other) && other.rows[crowd] === 12, JSON.stringify(other));
  await shoot("05-other-conversation");

  browser.click(`[data-conversation-link="${crowd}"]`);
  await browser.until<Rings>("元の会話へ戻る", RINGS, (value) => value.open === crowd && value.bar, 5000);
  browser.click(TOGGLE_BAR);
  browser.click(`[data-conversation-link="${slow}"]`);
  await browser.until<Rings>("ほかの会話へ移る", RINGS, (value) => value.open === slow, 5000);
  browser.click(`[data-conversation-link="${crowd}"]`);
  const back = await browser.until<Rings>("もう一度戻る", RINGS, (value) => value.open === crowd && value.heading !== null, 5000);
  run.check("畳んだ会話は、切り替えて戻っても畳んだまま", !back.bar, JSON.stringify(back));
  await run.settled();
  await browser.until<Rings>("終わった会話の輪が消える", RINGS, (value) => value.rows[crowd] === undefined, 6000);
  const seen = browser.eval<Rings[]>("window.__rings");
  const counts = seen.map((rings) => rings.rows[crowd] ?? null).filter((count, i, all) => count !== all[i - 1]);
  const peak = counts.indexOf(12);
  const rising = counts.slice(0, peak + 1).filter((count) => count !== null);
  const falling = counts.slice(peak);
  run.check(
    "0体、1体、2体以上と増え、減って消える",
    [0, 1, 2].every((count) => rising.includes(count)) && rising.every((count, i) => i === 0 || count > rising[i - 1]!) && falling.at(-1) === null && falling.slice(0, -1).every((count, i) => i === 0 || (count !== null && count < falling[i - 1]!)),
    JSON.stringify(counts),
  );
  const split = seen.filter((rings) => (rings.heading || null) !== (rings.rows[rings.open] || null));
  run.check("途中のどの時点でも、ボタンの数が開いている会話の行と同じ", split.length === 0, split.length === 0 ? `${seen.length}回の変化` : JSON.stringify(split.slice(0, 3)));
  const finished = browser.eval<Rings>(RINGS);
  run.check("畳んだまま終わった会話は閉じたままで、開くボタンは残る", !finished.bar && finished.heading === 0, JSON.stringify(finished));
  browser.screenshot("06-finished");
  // 時間がかかるので、bot が終わった後に見る。12枚のカードがあるので、バーは上限の高さまで伸びる。
  browser.click(TOGGLE_BAR);
  await checkLowScreens(run);
  browser.viewport(1440, 900, 3);
  await sleep(600);
  browser.click(TOGGLE_BAR);

  await run.send("同時に2件頼む。文字数と逆順");
  const again = await browser.until<Rings>("0体に戻った会話でまた動く", RINGS, busy, 20_000);
  run.check("いったん0体になった会話は、また1体目が動くと開く", again.bar, JSON.stringify(again));
  browser.click(TOGGLE_BAR);
  browser.open(`/c/${crowd}`);
  const reloaded = await browser.until<Rings>("読み込み直す", RINGS, busy, 10_000);
  run.check("読み込み直すと、畳んだ記憶は消えて開く", reloaded.bar, JSON.stringify(reloaded));
  await run.settled();

  await run.newConversation();
  await run.send("マネージャーに頼む。文字数と逆順");
  const managed = await run.createdId();
  const nested = await browser.until<Rings>("マネージャーとワーカー2体が動く", RINGS, (value) => value.rows[managed] === 3, 20_000);
  run.same("bot の下で動く bot も1体と数える", [nested.heading, Object.entries(nested.bots).sort()], [3, [["count-worker", 1], ["counter-manager", 1], ["reverse-worker", 1]]]);
  browser.screenshot("07-nested");
  await run.settled();
  await browser.until<Rings>("入れ子が終わると輪が消える", RINGS, (value) => value.rows[managed] === undefined && value.heading === 0 && Object.keys(value.bots).length === 0, 6000);
  browser.viewport(1440, 900);
  run.noErrors();
  run.offline();
}

const WAITING = `[...document.querySelectorAll("[data-queued-message]")].map((e) => ({ id: e.dataset.queuedMessage, text: e.querySelector("span:nth-of-type(2)").textContent }))`;
const DRAFT = `document.querySelector('[data-testid="composer-input"]').value`;
const COMPOSING_ESCAPE = `(() => { const input = document.querySelector('[data-testid="composer-input"]'); input.focus(); input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true })); input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); return true; })()`;
const FLOW = `[...document.querySelectorAll("[data-role]")].map((e) => (e.dataset.role === "user" ? e.textContent.trim() : "CoS"))`;
type Waiting = { id: string; text: string };

const handedTexts = (log: LogEvent[]) => log.flatMap((event) => (event.kind === "user" ? [event.text] : []));

async function drivePipeline(run: Run): Promise<void> {
  const { browser, state } = run;
  const waiting = () => browser.eval<Waiting[]>(WAITING);
  const waitFor = (texts: string[]) =>
    browser.until<Waiting[]>(`待ちが ${texts.join("、") || "空"} になる`, WAITING, (value) => JSON.stringify(value.map((message) => message.text)) === JSON.stringify(texts));
  const button = (messageId: string, name: string) => `[data-queued-message="${messageId}"] [data-testid="${name}"]`;

  browser.open("/");
  await browser.until<boolean>("入力欄が使える", COMPOSER_READY, (ready) => ready);
  await run.send("道具を使って調べて");
  const during = await run.createdId();
  await run.status("running");
  await run.sendWithEnter("追加の1通目");
  await run.sendWithEnter("追加の2通目");
  const both = browser.eval<Counts & { send: boolean }>(`({ ...${COUNTS}, send: document.querySelector('[data-testid="composer-send"]') !== null })`);
  run.check("返事の途中は、送信と停止の両方のボタンが出る", both.stop && both.send);
  browser.screenshot("01-sent-during-reply");
  await run.settled();
  const duringLog = readLog(state, during);
  run.same("途中で続けて送った2通が、順に1回ずつ渡る", handedTexts(duringLog), ["道具を使って調べて", "追加の1通目", "追加の2通目"]);
  run.check("返事の途中に渡っている", duringLog.some((event) => event.kind === "user" && event.during === true));
  const flow = browser.eval<string[]>(FLOW);
  run.check(
    "渡した文が返事の間に出て、続きがその下に付き、中断の表示が無い",
    flow[0] === "道具を使って調べて" && flow[1] === "CoS" && flow.at(-1) === "CoS" && flow.indexOf("追加の1通目") > 1 && flow.indexOf("追加の2通目") > flow.indexOf("追加の1通目") && browser.eval<Counts>(COUNTS).notices.length === 0,
    JSON.stringify(flow),
  );
  run.same("渡った文は待ちから消える", await waiting(), []);
  browser.screenshot("02-during-done");
  await run.openConversation(during);
  run.same("読み直しても、同じ並びになる", browser.eval<string[]>(FLOW), flow);

  await run.newConversation();
  await run.send("3体に頼む");
  const id = await run.createdId();
  await browser.until<Card[]>("同じ bot 3体が別々のカードで動く", CARDS, (value) => value.length === 3 && value.every((card) => card.bot === "char-counter" && card.status === "running" && card.steps > 0), 30_000);
  run.check("同じ bot 3体が別々のカードで動く", true);
  await run.status("done");
  await run.sendWithEnter("ゆっくり書いて");
  await run.status("running");
  for (const text of ["待ちA", "待ちB", "待ちC"]) await run.sendWithEnter(text);
  const before = await waitFor(["待ちA", "待ちB", "待ちC"]);
  browser.screenshot("03-waiting");
  await run.openConversation(id);
  run.same("途中で読み直しても、待ちが同じ ID で残る", await waitFor(["待ちA", "待ちB", "待ちC"]), before);

  browser.fill('[data-testid="composer-input"]', "書きかけ");
  browser.click(button(before[1]!.id, "edit-queued"));
  await waitFor(["待ちA", "待ちC"]);
  run.same("待ちを入力欄に戻すと、書きかけも残る", await browser.until<string>("入力欄に戻る", DRAFT, (value) => value.includes("待ちB")), "待ちB\n書きかけ");
  browser.screenshot("04-edit-queued");
  browser.eval<boolean>(COMPOSING_ENTER);
  browser.eval<boolean>(COMPOSING_ESCAPE);
  await sleep(600);
  run.same(
    "変換中の Enter では送らず、変換中の Esc では止めない",
    [browser.eval<string>(DRAFT), browser.eval<Root>(ROOT)?.status, (await waiting()).length],
    ["待ちB\n書きかけ", "running", 2],
  );
  browser.click(button(before[0]!.id, "cancel-queued"));
  await waitFor(["待ちC"]);
  run.same("取り消しだけなら、入力欄は変わらない", browser.eval<string>(DRAFT), "待ちB\n書きかけ");

  const cancelPath = `/api/conversations/${id}/messages/${before[2]!.id}/cancel`;
  browser.answerRequests(cancelPath, { canceled: false });
  try {
    browser.click(button(before[2]!.id, "edit-queued"));
    await browser.until<boolean>("間に合わなかったと出る", `document.querySelector('[data-part="send-error"]') !== null`, (shown) => shown);
    run.same("取り消しが間に合わなければ、入力欄に戻さず、そう出す", browser.eval<string>(DRAFT), "待ちB\n書きかけ");
    browser.screenshot("05-too-late");
  } finally {
    browser.restoreRequests();
  }

  browser.focus('[data-testid="composer-input"]');
  browser.press("Escape");
  await waitFor([]);
  const afterStop = readLog(state, id);
  const stoppedAt = afterStop.findIndex((event) => event.kind === "run_finished" && event.status === "aborted");
  run.check(
    "Esc で返事だけが止まり、待ちが次の返事に進む",
    stoppedAt > 0 && afterStop.findIndex((event) => event.kind === "user" && event.text === "待ちC") > stoppedAt,
  );
  run.same("Esc の後も bot は3体とも動いている", browser.eval<Root>(ROOT)?.runningJobs, 3);
  browser.screenshot("06-escaped");
  run.same("取り消した文は渡らず、残した文は1回だけ渡る", handedTexts(readLog(state, id)), ["3体に頼む", "ゆっくり書いて", "待ちC"]);
  browser.fill('[data-testid="composer-input"]', "");

  const [target] = browser.eval<Card[]>(CARDS);
  browser.click(`[data-job-id="${target!.id}"] [data-testid="stop-job"]`);
  await browser.until<Card[]>("1体だけ止まる", CARDS, (value) => value.find((card) => card.id === target!.id)?.status === "aborted");
  run.same("1体を止めても、残りは動き続ける", browser.eval<Card[]>(CARDS).map((card) => card.status), ["aborted", "running", "running"]);
  browser.screenshot("07-one-stopped");
  await run.settled(150_000);
  const finished = readLog(state, id);
  run.same("残りの2体は最後まで終わる", [...jobStatuses(finished).values()].sort(), ["aborted", "done", "done"]);
  const lastJob = finished.findLastIndex((event) => event.kind === "job_finished");
  run.check(
    "bot が終わると、話しかけなくても CoS の返事が始まる",
    finished.slice(lastJob).some((event) => event.kind === "notices") && finished.at(-1)?.kind === "run_finished" && handedTexts(finished).length === 3,
  );
  browser.screenshot("08-woken");

  await run.send("bot に伝えて");
  await browser.until<Card[]>("終わった bot が動き出す", CARDS, (value) => value.some((card) => card.status === "running"));
  const resumed = readLog(state, id).findLast((event) => event.kind === "job_message");
  await run.settled();
  const told = resumed?.kind === "job_message" ? resumed.jobId : "";
  run.check("終わった bot に追加の指示を送ると、同じカードが実行中に戻り、もう一度終わる", readLog(state, id).some((event) => event.kind === "job_resumed" && event.jobId === told) && browser.eval<Card[]>(CARDS).length === 3 && browser.eval<Card[]>(CARDS).find((card) => card.id === told)?.status === "done", told);
  run.openCards();
  browser.click(`[data-job-id="${told}"] [data-part="transcript"] > summary`);
  run.same("追加の指示が、カードの会話の中に出る", browser.eval<number>(`document.querySelectorAll('[data-job-id="${told}"] [data-part="job-message"]').length`), 1);
  browser.eval<null>(`(document.querySelector('[data-part="job-message"]').scrollIntoView({ block: "center" }), null)`);
  await sleep(400);
  browser.screenshot("09-job-message");

  await run.newConversation();
  await run.send("マネージャーに頼む");
  const managed = await run.createdId();
  await browser.until<Card[]>("ワーカーが2体とも動く", CARDS, (value) => value.length === 3 && value.every((card) => card.status === "running"), 30_000);
  browser.click('[data-job-id] [data-bot-id="count-worker"] [data-testid="stop-job"]');
  await browser.until<LogEvent["kind"][]>("ワーカーが1体だけ止まる", `[...document.querySelectorAll('[data-testid="stop-job"]')].map((e) => e.closest("[data-job-id]").dataset.botId)`, (value) => JSON.stringify(value) === JSON.stringify(["counter-manager", "reverse-worker"]));
  run.check("入れ子のワーカーも、カードから1体だけ止められる", true);
  browser.click('[data-testid="stop-all"]');
  await browser.until<Root>("全部止まる", ROOT, (root) => root?.runningJobs === 0);
  await run.settled();
  run.same("全部止めると、動いている bot がいなくなり、操作も消える", browser.eval<number>(`document.querySelectorAll('[data-testid="stop-all"], [data-testid="stop-job"]').length`), 0);
  run.check("止めた bot の知らせで、CoS は起きない", !readLog(state, managed).some((event) => event.kind === "notices" && event.during === undefined));
  browser.screenshot("10-all-stopped");

  await run.newConversation();
  await run.send("3体に頼む");
  const restarted = await run.createdId();
  await browser.until<Root>("3体が動く", ROOT, (root) => root?.runningJobs === 3 && root.status === "done", 30_000);
  await run.sendWithEnter("ゆっくり書いて");
  await run.status("running");
  await run.sendWithEnter("立て直しをまたぐ文");
  await waitFor(["立て直しをまたぐ文"]);
  await restartServer(state, () => undefined);
  await browser.until<string[]>("待ちの文が渡る", FLOW, (value) => value.includes("立て直しをまたぐ文"), 30_000);
  await run.settled();
  const acrossRestart = readLog(state, restarted);
  run.same("サーバーを立て直しても、待ちの文が1回だけ渡る", handedTexts(acrossRestart), ["3体に頼む", "ゆっくり書いて", "立て直しをまたぐ文"]);
  run.same("立て直しで止まった bot は、中断のカードになる", browser.eval<Card[]>(CARDS).map((card) => card.status), ["aborted", "aborted", "aborted"]);
  const acrossFlow = browser.eval<string[]>(FLOW);
  await run.openConversation(restarted);
  run.same("読み直しても、立て直しの前後が同じ並びになる", browser.eval<string[]>(FLOW), acrossFlow);
  browser.screenshot("11-restarted");
  run.noErrors();
  run.offline();
}

const RECORD_NOTICE = `document.querySelector('[data-part="session-notice"]')?.dataset.sessionState ?? null`;
const SEND_OFF = `document.querySelector('[data-testid="composer-send"]').disabled`;
const COPY = (target: string) => `[data-testid="copy-resume"][data-resume-target="${target}"]`;

async function restartServer(state: State, between: () => void): Promise<void> {
  await stopProcess(state.pid, "src/server/index.ts");
  between();
  state.pid = startServer(state);
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  await waitForServer(state);
}

async function driveRecords(run: Run): Promise<void> {
  const { browser, state } = run;
  const linksOf = (id: string) => api<ConversationSessions>(state, `/api/conversations/${id}/sessions`);
  // 画面から写したコマンドの claude だけを偽物に替えて、シェルで動かす。
  const inTerminal = (command: string, prompt: string) => {
    const env = { ...process.env, CLAUDE_CONFIG_DIR: CLAUDE_DIR, LAUNCHER: state.launcher, PROMPT: prompt };
    const done = Bun.spawnSync(["/bin/sh", "-c", `claude() { "$LAUNCHER" "$@"; }\n${command} -p "$PROMPT"`], { env });
    if (done.exitCode !== 0) throw new Error(`端末の続きが失敗した: ${done.stderr.toString()}`);
  };
  const copied = async (target: string): Promise<string> => {
    await browser.until<boolean>("写すボタンが出る", `document.querySelector('${COPY(target)}') !== null`, (shown) => shown);
    browser.eval<null>(`(window.__copied = null, navigator.clipboard.writeText = (text) => { window.__copied = text; return Promise.resolve(); }, null)`);
    browser.click(COPY(target));
    await browser.until<string>("写したと出る", `document.querySelector('${COPY(target)}').dataset.copied`, (value) => value === "true");
    return browser.eval<string>("window.__copied");
  };

  browser.open("/");
  await browser.until<boolean>("入力欄が使える", COMPOSER_READY, (ready) => ready);
  run.same("新しい会話には、続けるコマンドが無い", browser.eval<number>(`document.querySelectorAll('[data-testid="copy-resume"]').length`), 0);
  await run.send("同時に2件");
  const id = await run.createdId();
  await run.settled();
  const links = await linksOf(id);
  const entrance = links.entrance.state === "present" ? links.entrance : undefined;
  const [jobId, job] = Object.entries(links.jobs)[0] ?? [];
  if (!entrance || !jobId || job?.state !== "present") throw new Error(`記録へのリンクが無い: ${JSON.stringify(links)}`);
  run.same("会話から、CoS のセッションを続けるコマンドを写せる", await copied("cos"), entrance.command);
  browser.screenshot("01-copied");
  run.openCards();
  run.same("委譲のカードから、bot のセッションを続けるコマンドを写せる", await copied(jobId), job.command);
  browser.eval<null>(`(document.querySelector('${COPY(jobId)}').scrollIntoView({ block: "center" }), null)`);
  await sleep(400);
  browser.screenshot("02-job-copied");

  inTerminal(entrance.command, "端末からの1通");
  inTerminal(job.command, "端末から bot への1通");
  await run.openConversation(id);
  const flow = await browser.until<string[]>("端末で続けた分が出る", FLOW, (value) => value.includes("端末からの1通"));
  run.same("端末で続けた分が、開くと最後に1回だけ出る", flow.slice(-2), ["端末からの1通", "CoS"]);
  const jobTexts = () => readLog(state, id).flatMap((event) => ("jobId" in event && event.jobId === jobId && (event.kind === "job_message" || event.kind === "text") ? [event.text] : []));
  run.same("bot の仕事で続けた分も、そのカードに入る", jobTexts().slice(-2), ["端末から bot への1通", "端末で答えた: 端末から bot への1通"]);
  browser.screenshot("03-from-terminal");
  await run.openConversation(id);
  await sleep(1000);
  run.same("開き直しても増えない", browser.eval<string[]>(FLOW), flow);

  const cards = browser.eval<Card[]>(CARDS).map(({ id: card, bot, status, steps }) => [card, bot, status, steps]);
  const copy = join(state.home, "conversations", `${id}.jsonl`);
  await restartServer(state, () => rmSync(copy));
  await run.openConversation(id);
  run.same("控えを消して立て直しても、同じ並びに戻る", browser.eval<string[]>(FLOW), flow);
  run.same("委譲のカードも、同じ状態と件数に戻る", browser.eval<Card[]>(CARDS).map(({ id: card, bot, status, steps }) => [card, bot, status, steps]), cards);
  run.check("控えのファイルも作り直される", existsSync(copy));
  browser.screenshot("04-rebuilt");
  await run.send("ありがとう");
  await run.settled();
  const sessions = readLog(state, id).flatMap((event) => (event.kind === "run_started" ? [event.sessionId] : []));
  run.same("立て直した後の1通も、同じセッションで続く", [...new Set(sessions)], [entrance.sessionId]);

  const folder = readdirSync(join(CLAUDE_DIR, "projects")).find((name) => existsSync(join(CLAUDE_DIR, "projects", name, `${entrance.sessionId}.jsonl`)));
  if (!folder) throw new Error("偽の claude の記録が無い");
  const file = join(CLAUDE_DIR, "projects", folder, `${entrance.sessionId}.jsonl`);
  chmodSync(file, 0);
  await run.openConversation(id);
  await browser.until<string | null>("読めないと出る", RECORD_NOTICE, (value) => value === "unreadable");
  browser.fill('[data-testid="composer-input"]', "書きかけの文");
  run.same("読めない間は送れず、これまでの画面は残る", [browser.eval<boolean>(SEND_OFF), browser.eval<string[]>(FLOW).length], [true, flow.length + 2]);
  browser.screenshot("05-unreadable");
  chmodSync(file, 0o600);
  browser.click('[data-testid="reload-session"]');
  await browser.until<string | null>("読み直すと消える", RECORD_NOTICE, (value) => value === null);
  run.same("読み直すと送れるようになり、書きかけも残る", [browser.eval<boolean>(SEND_OFF), browser.eval<string>(DRAFT)], [false, "書きかけの文"]);

  rmSync(file);
  const kept = readLog(state, id).length;
  await run.sendWithEnter("書きかけの文");
  await browser.until<string | null>("記録が無いと出る", RECORD_NOTICE, (value) => value === "missing");
  run.same("開いている間に記録が無くなっても、始めずに文を入力欄へ戻す", [await browser.until<string>("入力欄に戻る", DRAFT, (value) => value !== ""), browser.eval<boolean>(SEND_OFF), readLog(state, id).length], ["書きかけの文", true, kept]);
  run.same("sessionId が出て、続けるコマンドは消える", [browser.eval<string>(`document.querySelector('[data-part="session-notice"]').dataset.sessionId`), browser.eval<number>(`document.querySelectorAll('${COPY("cos")}').length`)], [entrance.sessionId, 0]);
  browser.screenshot("06-missing");
  browser.click('[data-testid="start-new"]');
  await browser.until<Root>("新しい会話へ移る", ROOT, (root) => root?.id === "" && root.loaded === "true");
  run.same("書きかけの文が、新しい会話へ移る", await browser.until<string>("書きかけ", DRAFT, (value) => value !== ""), "書きかけの文");
  browser.screenshot("07-start-new");
  browser.click('[data-testid="composer-send"]');
  const next = await run.createdId();
  await run.settled();
  run.check("新しい会話は、別のセッションで始まる", next !== id && readLog(state, next).some((event) => event.kind === "run_started" && event.sessionId !== entrance.sessionId));
  run.noErrors();
  run.offline();
}

const PROBLEM = `document.querySelector('[data-part="connection-problem"]')?.dataset.problem ?? null`;
const CONNECTION = `({ state: document.querySelector("[data-conversation-id]")?.dataset.connection ?? null, notice: document.querySelector('[data-part="connection-lost"]') !== null })`;
type Connection = { state: string | null; notice: boolean };

async function setTunnel(state: State, up: boolean): Promise<void> {
  const response = await fetch(`${state.siteUrl}/__fixture/tunnel?up=${up ? 1 : 0}`, { method: "POST" });
  if (!response.ok) throw new Error(`偽のトンネルを切り替えられなかった: ${response.status}`);
}

async function driveSite(direct: Run): Promise<void> {
  const local = direct.state;
  const state: State = { ...local, url: local.siteUrl };
  const run = new Run(state, "site", direct.checks);
  const { browser } = run;

  browser.open("/");
  await browser.until<number>("会話の一覧", `document.querySelectorAll("[data-conversation-link]").length`, (count) => count > 0);
  run.same("つながっている間は、切断の表示が無い", browser.eval<string | null>(PROBLEM), null);
  await run.newConversation();
  browser.eval<boolean>(WATCH_STREAM);
  await run.send("サイトからのあいさつ");
  const id = await run.createdId();
  await run.status("done");
  const lengths = browser.eval<number[]>("window.__cosLengths");
  run.check("サイトを通しても、文が途中から流れてくる", lengths.length >= 3, `長さの変化 ${lengths.join(",").slice(0, 200)}`);
  browser.screenshot("01-streamed");

  // 選ぶ操作は POST なので、中継と Origin の許可がここで通る。
  const sitePicked = async (model: string) => {
    await browser.until<Picker>("サイトでもモデルの選択が出る", PICKER, (value) => value !== null);
    browser.select('[data-testid="model-select"]', model);
    await sleep(800);
    return (await api<ModelSettings>(local, "/api/models")).choice;
  };
  run.same("サイトを通してモデルを選べる", await sitePicked("opus"), { model: "opus" });
  run.same("サイトを通して既定に戻せる", await sitePicked(""), {});

  await run.newConversation();
  await run.send("ゆっくり書いて");
  const slowId = await run.createdId();
  await browser.until<{ length: number }>("流れ始める", LAST_COS_LENGTH, (value) => value.length > 0);
  await setTunnel(local, false);
  await browser.until<Connection>("途中で切れると会話に表示が出る", CONNECTION, (value) => value.notice, 20_000);
  browser.screenshot("02-cut-while-running");
  const cutLength = browser.eval<{ length: number }>(LAST_COS_LENGTH).length;
  await setTunnel(local, true);
  const resumed = await browser.until<{ length: number }>("戻ると続きが出る", LAST_COS_LENGTH, (value) => value.length > cutLength, 20_000);
  run.check("途中で切れて戻ると、続きから出る", true, `${cutLength}字から${resumed.length}字`);
  await browser.until<Connection>("戻ると会話の表示が消える", CONNECTION, (value) => value.state === "open" && !value.notice, 20_000);
  run.same("つなぎ直しても、送った文は1つのまま", browser.eval<Counts>(COUNTS).users, 1);
  if (browser.eval<Counts>(COUNTS).stop) browser.click('[data-testid="stop"]');
  await browser.until<Root>("1通が終わる", ROOT, (root) => root !== null && root.status !== "running", 60_000);
  run.check("サーバーの記録も終わっている", readLog(local, slowId).some((event) => event.kind === "run_finished"));

  await stopProcess(local.pid, "src/server/index.ts");
  browser.open("/");
  await browser.until<string | null>("サーバーを止めると、開いたままの画面に出る", PROBLEM, (value) => value === "unreachable", 25_000);
  run.check("サーバーが止まっていても画面は開き、つながらないと出る", browser.eval<boolean>(`document.querySelector('[data-testid="composer-input"]') !== null`));
  browser.screenshot("03-server-down");
  browser.open(`/c/${id}`);
  await browser.until<Connection>("会話の画面にも出る", CONNECTION, (value) => value.notice, 20_000);
  browser.screenshot("04-server-down-conversation");

  local.pid = startServer(local);
  writeFileSync(STATE_FILE, JSON.stringify(local, null, 2));
  await waitForServer(local);
  await browser.until<Root>("サーバーを戻すと、読み込み直さずに会話が読める", ROOT, (root) => root?.id === id && root.status === "done" && root.loaded === "true", 25_000);
  await browser.until<Connection>("会話の表示が消える", CONNECTION, (value) => value.state === "open" && !value.notice, 20_000);
  run.check("サーバーを戻すと、読み込み直さずに復帰する", true);
  browser.screenshot("05-recovered");
  await run.send("戻った後のあいさつ");
  await browser.until<Counts>("2通目が送れる", COUNTS, (value) => value.users === 2);
  await run.status("done");
  run.check("復帰の後に送れる", true);
  const shown = await openImages(run, local);
  run.check("サイトを通しても画像が表示される", shown.every((image) => image.width > 0), JSON.stringify(shown));
  browser.screenshot("06-images");
  run.offline();
}

const LINK = (id: string) => `document.querySelector('[data-conversation-link="${id}"]')`;
const TOOL = `[data-tool-id="${OWN_TOOL}"]`;
const TOOL_STATE = `(() => { const tool = document.querySelector('${TOOL}'); return { detail: tool.dataset.toolDetail ?? null, input: tool.textContent.includes("${INPUT_END}"), output: tool.textContent.includes("${OUTPUT_END}"), failed: tool.querySelector('[data-part="tool-detail-failed"]') !== null }; })()`;
type ToolLook = { detail: string | null; input: boolean; output: boolean; failed: boolean };
const HEAVY_OPEN_MS = 2500;
const openAndWatch = (id: string) => `(() => {
  const watch = (window.__open = { ms: null, skeleton: false, welcome: false, partial: false });
  const from = performance.now();
  ${LINK(id)}.click();
  const look = () => {
    const root = document.querySelector('[data-conversation-id="${id}"]');
    if (document.querySelector('[data-slot="aui_thread-history-skeleton"]')) watch.skeleton = true;
    if (root?.querySelector(".aui-thread-welcome-root")) watch.welcome = true;
    if (root?.querySelector("[data-role]") && !root.textContent.includes("${HEAVY_END}")) watch.partial = true;
    if (root?.textContent.includes("${HEAVY_END}")) watch.ms = Math.round(performance.now() - from);
    else setTimeout(look, 10);
  };
  look();
  return true;
})()`;

async function driveOpen(direct: Run): Promise<void> {
  const [heavy, stalled, split] = ["c-heavy-first", "c-heavy-stalled", "c-heavy-split"] as const;
  writeSeed(direct.state.home, heavyConversation(heavy, "道具の出力が長い会話"));
  writeSeed(direct.state.home, heavyConversation(stalled, "返事が来ない会話"));
  writeSeed(direct.state.home, heavyConversation(split, "分かれて届く会話", 60));
  const route = await spawnSlowRoute({ target: direct.state.url, web: process.env.COS_VERIFY_WEB, kbps: 2000, delayMs: 60 });
  const run = new Run({ ...direct.state, url: route.url }, "open", direct.checks);
  const { browser } = run;
  const opened = () => browser.until<{ ms: number | null; skeleton: boolean; welcome: boolean; partial: boolean }>("会話の終わりの文が出る", "window.__open", (value) => value.ms !== null, 20_000);
  // 返事を遅らせた要求があると agent-browser の open は戻らないので、ページの中から移る。
  const go = (path: string) => browser.eval<boolean>(`(setTimeout(() => location.assign("${path}"), 0), true)`);
  const links = `document.querySelectorAll("[data-conversation-link]").length`;
  const ready = `(() => { const root = document.querySelector("[data-conversation-id]"); return root?.dataset.loaded === "true" && root.dataset.connection === "open"; })()`;
  try {
    browser.open("/favicon.svg");
    await route.hold(/^\/api\/conversations$/, 5000);
    go("/");
    const listed = await browser.until<number>("一覧の返事が読み直しの間隔より遅くても、一覧が出る", links, (count) => count > 0, 12_000).catch(() => 0);
    run.check("一覧の返事が読み直しの間隔（4秒）より遅くても、一覧が出る", listed > 0, `${listed}本`);
    await route.reset();
    await browser.until<number>("一覧", links, (count) => count > 0);

    browser.eval<boolean>(openAndWatch(heavy));
    const first = await opened();
    await sleep(300);
    const full = statSync(join(direct.state.home, "conversations", `${heavy}.jsonl`)).size;
    const bytes = await route.received(/\/events/);
    run.check("受け取る量が、記録の3割より少ない", bytes < full * 0.3, `${bytes} / ${full} byte`);
    run.check(`細い回線でも、長い会話が${HEAVY_OPEN_MS}msまでに出る`, first.ms! < HEAVY_OPEN_MS, `${first.ms}ms`);
    const GAP = `(() => { const view = document.querySelector('[data-slot="aui_thread-viewport"]'); return Math.round(view.scrollHeight - view.clientHeight - view.scrollTop); })()`;
    const gap = browser.eval<number>(GAP);
    run.check("開くと末尾が見える", gap <= 2, `末尾まで${gap}px`);
    browser.screenshot("01-heavy");

    await route.fail(/\/tools\//);
    browser.click(`${TOOL} button`);
    const failed = await browser.until<ToolLook>("全文を読めなかったと出る", TOOL_STATE, (value) => value.failed, 5000).catch(() => undefined);
    run.check("道具の全文を読めなかったら、そう出る", failed?.failed === true && !failed.output);
    browser.screenshot("02-detail-failed");
    await route.fail(undefined);
    if (failed) browser.click('[data-testid="retry-tool-detail"]');
    await browser.until<ToolLook>("全文が出る", TOOL_STATE, (value) => value.input && value.output && !value.failed);
    run.check("道具を開くと、入力も出力も全文が読める", true);
    browser.screenshot("03-detail");

    browser.eval<boolean>(`(${LINK("c-seed-plain")}.click(), true)`);
    await browser.until<boolean>("別の会話", `document.querySelector('[data-conversation-id="c-seed-plain"]') !== null && ${ready}`, (ok) => ok);
    await sleep(300);
    await route.reset();
    browser.eval<boolean>(openAndWatch(heavy));
    const back = await opened();
    await browser.until<boolean>("戻った会話がつながる", ready, (ok) => ok);
    await sleep(300);
    run.check("一度開いた会話に戻ると、骨組みを挟まない", !back.skeleton && back.ms! < 200, `${back.ms}ms、骨組み ${back.skeleton}`);
    const more = await route.received(/\/events/);
    run.check("戻ったときは、続きだけを受け取る", more < 2000, `${more} byte`);
    browser.screenshot("04-back");

    await route.reset();
    await route.pause(/\/events/, 40_000, 1500);
    browser.eval<boolean>(openAndWatch(split));
    const parts = await opened();
    await sleep(500);
    run.check("分かれて届いても、新しい会話の画面も途中の中身も出さない", !parts.welcome && !parts.partial && parts.ms! >= 1500, JSON.stringify(parts));
    const tail = browser.eval<{ gap: number; height: number }>(`({ gap: ${GAP}, height: document.querySelector('[data-slot="aui_thread-viewport"]').scrollHeight })`);
    run.check("分かれて届いても、画面より長い会話の末尾が見える", tail.gap <= 2 && tail.height > 3000, JSON.stringify(tail));
    browser.eval<boolean>(`(${LINK(heavy)}.click(), true)`);
    await browser.until<boolean>("別の会話", `document.querySelector('[data-conversation-id="${heavy}"]') !== null && ${ready}`, (ok) => ok);
    browser.eval<boolean>(openAndWatch(split));
    await opened();
    await sleep(500);
    const again = browser.eval<number>(GAP);
    run.check("画面より長い会話に戻っても、末尾が見える", again <= 2, `末尾まで${again}px`);

    await route.reset();
    await route.stall(/\/events/, 1);
    browser.eval<boolean>(openAndWatch(stalled));
    const noted = await browser.until<boolean>("待っている物が出る", `document.querySelector('[data-part="waiting"]') !== null`, (ok) => ok, 6000).catch(() => false);
    run.check("返事が来ない間、何を待っているかが出る", noted);
    browser.screenshot("05-waiting");
    const recovered = await opened().catch(() => undefined);
    run.check("返事の来ない接続を捨ててつなぎ直し、中身が出る", recovered !== undefined, `${recovered?.ms}ms`);
    run.check("中身が出たら、待っている表示は消える", browser.eval<boolean>(`document.querySelector('[data-part="waiting"]') === null`));

    await route.reset();
    await route.hold(/^\/api\/conversations$/, 6000);
    go(`/c/${heavy}`);
    const kept = await browser.until<number>("前回の一覧", links, (count) => count > 0, 3000).catch(() => 0);
    const title = browser.eval<string | null>(`document.querySelector('[data-part="page-title"]')?.textContent ?? null`);
    run.check("読み込み直すと、返事を待たずに前回の一覧と題が出る", kept > 0 && title === "道具の出力が長い会話", `${kept}本、題「${title}」`);
    browser.screenshot("06-remembered-list");
  } finally {
    route.stop();
  }
}

// 会話の末尾を追う動き。末尾にいれば残りは 0px、上を読んでいれば位置は動かない。
const VIEW = `document.querySelector('[data-slot="aui_thread-viewport"]')`;
const PLACE = `(() => { const v = ${VIEW}; return { top: Math.round(v.scrollTop), gap: Math.round(v.scrollHeight - v.scrollTop - v.clientHeight), height: v.scrollHeight }; })()`;
type Place = { top: number; gap: number; height: number };
// 開いた直後に、既にある発言と道具の行で動きが付いている要素の数。
const FADING = `[...document.querySelectorAll('[data-slot="aui_message-group"] *, [data-part="live"] > li')].filter((e) => getComputedStyle(e).animationName === "enter").length`;
const WATCH_PLACE = `(() => { const at = () => ${PLACE}; const first = at(); const seen = (window.__places = { top: [first.top, first.top], gap: [first.gap, first.gap] }); clearInterval(window.__placeTimer); window.__placeTimer = setInterval(() => { const now = at(); seen.top = [Math.min(seen.top[0], now.top), Math.max(seen.top[1], now.top)]; seen.gap = [Math.min(seen.gap[0], now.gap), Math.max(seen.gap[1], now.gap)]; }, 50); return true; })()`;
// ホイールを回す所。狭い画面では右上にアクティビティが重なり、コピーのボタンの上ではスクロールしないことがあるので、下の帯のすぐ上に見えている段落にする。
const WHEEL_AT = `(() => { const limit = document.querySelector(".aui-thread-viewport-footer").getBoundingClientRect().top - 10; const line = [...${VIEW}.querySelectorAll(".aui-md-p")].map((e) => e.getBoundingClientRect()).filter((box) => box.bottom < limit).at(-1); return { x: Math.round(line.left + 10), y: Math.round(line.top + line.height / 2) }; })()`;
type Seen = { top: [number, number]; gap: [number, number] };
// 次に開く会話の記録を、先の4割だけ届けて、残りは __release() まで待たせる。
const HOLD_EVENTS = (count: number) => `(() => { const Real = window.EventSource; const held = []; let open = true; window.__release = () => { open = false; window.EventSource = Real; held.splice(0).forEach((run) => run()); return true; }; window.EventSource = class extends Real { set onmessage(handler) { let seen = 0; super.onmessage = (event) => { if (open && ++seen > ${count}) held.push(() => handler(event)); else handler(event); }; } }; return true; })()`;

function longSeed(id: string): Parameters<typeof writeSeed>[1] {
  const delegated = buildSeeds(FIXTURES).find((seed) => seed.id === "c-seed-two-bots")!.events;
  const events = [...delegated];
  let seq = events.length;
  const at = events.at(-1)!.at;
  const push = (body: Record<string, unknown>) => events.push({ ...body, seq: ++seq, at } as LogEvent);
  for (let turn = 1; turn <= 20; turn++) {
    push({ kind: "user", text: `${turn}件目の依頼。長い会話の末尾を確かめる。` });
    push({ kind: "run_started", profile: "seed", model: "claude-haiku-5-5", sessionId: "seed-session", agents: ["cos"] });
    push({ kind: "tool_call", id: `${id}-tool-${turn}`, name: "Bash", input: { command: `echo ${turn}` } });
    push({ kind: "tool_result", id: `${id}-tool-${turn}`, output: `${turn}`, isError: false });
    push({ kind: "text", text: Array.from({ length: 6 }, (_, i) => `${turn}件目の返事の${i + 1}段落目。画面より長い会話にするための文。`).join("\n\n") });
    push({ kind: "run_finished", status: "done", durationMs: 1000 });
  }
  return { id, title: "長い会話", lastStatus: "done", events };
}

async function still(run: Run): Promise<Place> {
  let last = run.browser.eval<Place>(PLACE);
  for (let same = 0, i = 0; same < 4 && i < 60; i++) {
    await sleep(250);
    const now = run.browser.eval<Place>(PLACE);
    same = JSON.stringify(now) === JSON.stringify(last) ? same + 1 : 0;
    last = now;
  }
  return last;
}

const USERS = `document.querySelectorAll('[data-role="user"]').length`;
const PICTURES = `(() => { const all = [...document.querySelectorAll('[data-part="user-images"] img')]; return { all: all.length, shown: all.filter((image) => image.naturalWidth > 0).length }; })()`;
type Pictures = { all: number; shown: number };
// 画面のいちばん上に見えている発言の位置を見張る。それより上の中身が伸びて scrollTop が変わっても、この発言が止まっていればよい。
const WATCH_READING = `(() => { const box = ${VIEW}.getBoundingClientRect(); const line = [...document.querySelectorAll("[data-role]")].find((message) => message.getBoundingClientRect().bottom > box.top + 1); const top = () => Math.round(line.getBoundingClientRect().top); const seen = (window.__reading = [top(), top()]); clearInterval(window.__readingTimer); window.__readingTimer = setInterval(() => { const now = top(); seen[0] = Math.min(seen[0], now); seen[1] = Math.max(seen[1], now); }, 50); return true; })()`;

// 画像は届くまで高さが分からない。届くのを遅らせて、末尾にいる時と上を読んでいる時を確かめる。
async function driveLatePictures(direct: Run, width: number): Promise<void> {
  const id = `c-seed-pictures-${width}`;
  const png = readFileSync(join(REPO, "src", "web", "public", "apple-touch-icon.png"));
  const name = `${new Bun.CryptoHasher("sha256").update(png).digest("hex")}.png`;
  const dir = join(direct.state.home, "conversations", "images");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), png);
  const seed = longSeed(id);
  writeSeed(direct.state.home, { ...seed, title: "画像の多い会話", events: seed.events.map((event) => (event.kind === "user" ? { ...event, images: [name] } : event)) });
  const route = await spawnSlowRoute({ target: direct.state.url, web: process.env.COS_VERIFY_WEB, kbps: 100_000, delayMs: 0 });
  const run = new Run({ ...direct.state, url: route.url }, "scroll", direct.checks);
  const { browser } = run;
  try {
    for (const up of [0, 120, 1500]) {
      await route.reset();
      browser.open("/c/c-seed-plain");
      await browser.until<Root>("短い会話の読み込み", ROOT, (root) => root?.id === "c-seed-plain" && root.loaded === "true");
      await route.hold(/^\/api\/images\//, 4000);
      browser.eval(`(history.pushState(null, "", "/c/${id}"), dispatchEvent(new PopStateEvent("popstate")), true)`);
      await browser.until<Root>("画像の多い会話の読み込み", ROOT, (root) => root?.id === id && root.loaded === "true");
      await sleep(500);
      if (up > 0) {
        const at = browser.eval<{ x: number; y: number }>(WHEEL_AT);
        browser.mouse(at.x, at.y, -up);
        await sleep(700);
      }
      browser.eval(WATCH_READING);
      const early = browser.eval<Pictures>(PICTURES);
      const before = browser.eval<Place>(PLACE);
      run.check(`${width}px 画像より先に会話が出る（${up}px 上）`, early.all > 0 && early.shown === 0, JSON.stringify(early));
      await browser.until<Pictures>("画像が届く", PICTURES, ({ all, shown }) => all > 0 && shown === all, 20_000);
      const after = await still(run);
      run.check(`${width}px 画像で会話が伸びた（${up}px 上）`, after.height > before.height, `${before.height} → ${after.height}`);
      if (up === 0) {
        run.check(`${width}px 遅れて画像が届く: 末尾までの残りが 0px`, after.gap <= 1, `残り ${after.gap}px`);
        // 上へ動かした知らせが届く前に、画像で中身が伸びる場合。
        browser.eval(`(() => { const view = ${VIEW}; view.scrollTo({ top: view.scrollTop - 300, behavior: "instant" }); const image = [...view.querySelectorAll('[data-part="user-images"] img')].at(-1); image.style.height = "240px"; return true; })()`);
        const raced = await still(run);
        run.check(`${width}px 上へ動かしたのと同時に画像で伸びても、末尾へ飛ばない`, raced.gap >= 300, `残り ${raced.gap}px`);
      }
      else {
        const [low, high] = browser.eval<[number, number]>("window.__reading");
        run.check(`${width}px ${up}px 上を読んでいる時、上で遅れて届いた画像で、見えている発言が動かない`, before.gap > 20 && after.gap > 20 && high - low <= 1, `発言の位置 ${low}〜${high}、残り ${before.gap} → ${after.gap}px`);
      }
    }
  } finally {
    route.stop();
  }
}

async function driveScroll(run: Run): Promise<void> {
  const { browser, state } = run;
  const INPUT = '[data-testid="composer-input"]';
  const LINES = Array.from({ length: 12 }, (_, i) => `${i + 1}行目の書きかけ`).join("\n");
  const go = (path: string) => browser.eval(`(history.pushState(null, "", ${JSON.stringify(path)}), dispatchEvent(new PopStateEvent("popstate")), true)`);
  const loaded = (id: string) => browser.until<Root>(`会話 ${id} の読み込み`, ROOT, (root) => root?.id === id && root.loaded === "true");
  const other = async (id: string, text: string) => {
    const response = await fetch(`${state.url}/api/conversations/${id}/messages`, { method: "POST", headers: { "content-type": "application/json", origin: state.url }, body: JSON.stringify({ messageId: crypto.randomUUID(), text }) });
    if (!response.ok) throw new Error(`別の接続からの送信が失敗した: ${response.status}`);
  };
  const running = (id: string) => browser.until<Root>("返事が始まる", ROOT, (root) => root?.id === id && root.status === "running");

  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    browser.viewport(width, height);
    await driveLatePictures(run, width);
    const id = `c-seed-long-${width}`;
    const split = `c-seed-split-${width}`;
    writeSeed(state.home, longSeed(id));
    writeSeed(state.home, longSeed(split));
    const atEnd = async (step: string) => {
      const place = await still(run);
      run.check(`${width}px ${step}: 末尾までの残りが 0px`, place.gap <= 1, `残り ${place.gap}px`);
    };
    const unmoved = (step: string) => {
      const seen = browser.eval<Seen>("window.__places");
      run.check(`${width}px 上を読んでいる時、${step}で位置が動かない`, seen.top[1] - seen.top[0] <= 1, `scrollTop ${seen.top[0]}〜${seen.top[1]}`);
    };
    const followed = (step: string) => {
      const seen = browser.eval<Seen>("window.__places");
      run.check(`${width}px ${step}: 途中もずっと末尾`, seen.gap[1] <= 1, `残りの最大 ${seen.gap[1]}px`);
    };

    await run.openConversation(id);
    run.same(`${width}px 開いた直後に、薄い状態から出る発言や道具の行が無い`, browser.eval<number>(FADING), 0);
    await atEnd("長い会話を開く");

    go("/c/c-seed-plain");
    await loaded("c-seed-plain");
    go(`/c/${id}`);
    await loaded(id);
    await atEnd("切り替え");
    browser.open(`/c/${id}`);
    await loaded(id);
    await atEnd("再読み込み");

    go("/c/c-seed-plain");
    await loaded("c-seed-plain");
    // 一度開いた会話は続きだけを受け取るので、まだ開いていない会話を使う。
    browser.eval(HOLD_EVENTS(Math.floor(readLog(state, split).length * 0.4)));
    go(`/c/${split}`);
    const early = await browser.until<number>("先の分が出る", USERS, (count) => count > 0);
    run.check(`${width}px 記録の残りはまだ届いていない`, early < 21, `${early}件`);
    await atEnd("記録の先の分だけ届いた");
    browser.eval("window.__release()");
    await browser.until<number>("残りが出る", USERS, (count) => count === 21);
    await atEnd("記録の残りが後から届いた");

    go(`/c/${id}`);
    browser.fill(INPUT, LINES);
    await atEnd("末尾で入力欄を12行に伸ばす");
    browser.open(`/c/${id}`);
    await loaded(id);
    await atEnd("下書き12行の復元");
    browser.fill(INPUT, "x");
    browser.focus(INPUT);
    browser.press("End");
    browser.press("Backspace");
    await atEnd("入力欄が縮む");

    browser.eval(WATCH_PLACE);
    await run.send("長文を書いて");
    await atEnd("自分が送った直後");
    await run.status("done", 60_000);
    followed("長い返事が流れる間");
    await atEnd("返事の後");

    // ここから、上を読んでいる時。
    const wheel = (delta: number) => {
      const at = browser.eval<{ x: number; y: number }>(WHEEL_AT);
      browser.mouse(at.x, at.y, delta);
    };
    const button = () => browser.eval<boolean>(`!document.querySelector(".aui-thread-scroll-to-bottom").disabled`);
    for (const delta of [-80, -900]) {
      browser.eval(`(${VIEW}.scrollTo({ top: ${VIEW}.scrollHeight, behavior: "instant" }), true)`);
      await still(run);
      run.same(`${width}px 末尾では「↓」を出さない`, button(), false);
      wheel(delta);
      const up = await still(run);
      run.check(`${width}px ホイールで ${-delta}px 上へ動かせる`, up.gap > 20, `残り ${up.gap}px`);
      run.same(`${width}px ${-delta}px 上では「↓」が出る`, button(), true);

      browser.eval(WATCH_PLACE);
      await other(id, "ゆっくり書いて");
      await running(id);
      await run.status("done", 60_000);
      await still(run);
      unmoved(`別の接続からの文と返事の流れ（${-delta}px 上）`);
    }

    browser.eval(WATCH_PLACE);
    browser.fill(INPUT, LINES);
    await still(run);
    browser.fill(INPUT, "x");
    browser.focus(INPUT);
    browser.press("End");
    browser.press("Backspace");
    await still(run);
    unmoved("入力欄の高さの変化");

    await other(id, "3体に頼む");
    await running(id);
    await run.status("done");
    const before = await still(run);
    wheel(before.gap < 500 ? -900 : -10);
    await still(run);
    browser.eval(WATCH_PLACE);
    const replies = () => readLog(state, id).filter((event) => event.kind === "run_started").length;
    const startedRuns = replies();
    await run.settled(150_000);
    run.check(`${width}px bot の報告で返事が始まった`, replies() > startedRuns, `${startedRuns} → ${replies()}`);
    await still(run);
    unmoved("bot の報告で始まる返事");

    browser.click(".aui-thread-scroll-to-bottom");
    await atEnd("「↓」を押す");
    browser.eval(WATCH_PLACE);
    await other(id, "長文を書いて");
    await running(id);
    await run.status("done", 60_000);
    await atEnd("「↓」の後はまた追う");

    await other(id, "3体に頼む");
    await running(id);
    go("/c/c-seed-plain");
    await loaded("c-seed-plain");
    go(`/c/${id}`);
    await loaded(id);
    await browser.until<number>("bot の途中の行が出る", `document.querySelectorAll('[data-part="live"] > li').length`, (count) => count > 0);
    run.same(`${width}px bot が動く会話を開いた直後に、薄い状態から出る行が無い`, browser.eval<number>(FADING), 0);
    await atEnd("bot が動く会話を開く");
    await run.settled(150_000);
    await atEnd("bot が動く会話を開いて待つ");
    browser.screenshot(`01-end-${width}`);

    const jobId = readLog(state, id).find((event) => event.kind === "job_started")!;
    const anchor = jobId.kind === "job_started" ? `job-${jobId.jobId}` : "";
    go("/c/c-seed-plain");
    await loaded("c-seed-plain");
    go(`/c/${id}#${anchor}`);
    await loaded(id);
    await sleep(1500);
    const card = browser.eval<{ top: number; from: number; to: number }>(`(() => { const list = document.querySelector('[data-part="bot-bar-scroll"]').getBoundingClientRect(); return { top: Math.round(document.getElementById(${JSON.stringify(anchor)}).getBoundingClientRect().top), from: Math.round(list.top), to: Math.round(list.bottom) }; })()`);
    run.check(`${width}px #job- の指定では、アクティビティのそのカードへ移る`, card.top >= card.from - 1 && card.top < card.to && card.to > card.from, JSON.stringify(card));
    await atEnd("#job- の指定で開いた会話");
  }
  browser.viewport(1440, 900);
  run.noErrors();
  run.offline();
}

const DRIVERS: Record<Feature, (run: Run) => Promise<void>> = {
  chat: driveChat,
  delegation: driveDelegation,
  limits: driveLimits,
  bots: driveBots,
  running: driveRunning,
  pipeline: drivePipeline,
  records: driveRecords,
  open: driveOpen,
  scroll: driveScroll,
  site: driveSite,
  attention: driveAttention,
  sending: driveSending,
};

// 会話の中と待ちの列にある、自分の文。描くたびに控えて、途中で消える、二重になる、画像が空になる、を拾う。
type Outgoing = { users: Array<{ text: string; sending: boolean; images: number; blank: number }>; rows: Array<{ text: string; sending: boolean; images: number }>; composer: { text: string; images: number }; error: string };
const SHOWN = `(() => ({
  users: [...document.querySelectorAll('[data-role="user"]')].map((e) => ({ text: e.querySelector(".aui-user-message-content")?.textContent ?? "", sending: e.hasAttribute("data-sending"), images: e.querySelectorAll('[data-part="user-images"] img').length, blank: [...e.querySelectorAll('[data-part="user-images"] img')].filter((img) => !img.complete || img.naturalWidth === 0).length })),
  rows: [...document.querySelectorAll("[data-queued-message]")].map((e) => ({ text: e.querySelector("span:nth-of-type(2)")?.textContent ?? "", sending: e.hasAttribute("data-sending"), images: e.querySelectorAll('[data-part="queued-images"] img').length })),
  composer: { text: document.querySelector('[data-testid="composer-input"]')?.value ?? "", images: document.querySelectorAll('[data-part="composer-images"] img').length },
  error: document.querySelector('[data-part="send-error"]')?.textContent ?? "",
}))()`;
const WATCH_SHOWN = `(() => { window.__cosFrames = []; clearInterval(window.__cosWatch); window.__cosWatch = setInterval(() => { const shown = ${SHOWN}; const last = window.__cosFrames.at(-1); if (JSON.stringify(last) !== JSON.stringify(shown)) window.__cosFrames.push(shown); }, 16); return true; })()`;
const FRAMES = "window.__cosFrames";
const PASTE = (colors: string[]) => `(() => { const data = new DataTransfer(); const files = ${JSON.stringify(colors)}.map((color, i) => { const canvas = Object.assign(document.createElement("canvas"), { width: 320, height: 200 }); const context = canvas.getContext("2d"); context.fillStyle = color; context.fillRect(0, 0, 320, 200); const bytes = Uint8Array.from(atob(canvas.toDataURL("image/png").split(",")[1]), (c) => c.charCodeAt(0)); return new File([bytes], "paste-" + i + ".png", { type: "image/png" }); }); for (const file of files) data.items.add(file); document.querySelector('[data-testid="composer-input"]').dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })); return true; })()`;

async function driveSending(direct: Run): Promise<void> {
  const route = await spawnSlowRoute({ target: direct.state.url, web: process.env.COS_VERIFY_WEB, kbps: 100_000, delayMs: 0 });
  const run = new Run({ ...direct.state, url: route.url }, "sending", direct.checks);
  const { browser } = run;
  const input = '[data-testid="composer-input"]';
  const shown = () => browser.eval<Outgoing>(SHOWN);
  const until = (what: string, accept: (value: Outgoing) => boolean, timeoutMs = 20_000) => browser.until<Outgoing>(what, SHOWN, accept, timeoutMs);
  const compose = async (text: string, colors: string[]) => {
    if (colors.length > 0) {
      browser.eval<boolean>(PASTE(colors));
      await until("画像が添わる", (value) => value.composer.images === colors.length);
    }
    browser.fill(input, text);
  };
  const submit = () => browser.click('[data-testid="composer-send"]');
  const usersOf = (value: Outgoing) => value.users.map(({ text, images }) => ({ text, images }));
  try {
    // 新しい会話の最初の送信。送信と、出来た会話の読み込みの両方を遅らせる。
    browser.open("/");
    await browser.until<boolean>("入力欄", COMPOSER_READY, (ready) => ready);
    await route.hold(/\/messages|\/events/, 4000);
    await compose("画像つきで最初の依頼", ["#c33", "#36c"]);
    browser.eval<boolean>(WATCH_SHOWN);
    submit();
    const first = await until("送った直後に出る", (value) => value.users.length === 1, 3000);
    run.same("新しい会話でも、送った直後に文章と画像が送信中で出る", first.users, [{ text: "画像つきで最初の依頼", sending: true, images: 2, blank: 0 }]);
    browser.screenshot("01-first-sending");
    const id = await run.createdId();
    await until("通常の表示に変わる", (value) => value.users.length === 1 && !value.users[0]!.sending, 30_000);
    await run.status("done");
    const frames = browser.eval<Outgoing[]>(FRAMES);
    const from = frames.findIndex((frame) => frame.users.length > 0);
    const after = frames.slice(from);
    run.check("出てから終わるまで、消えず、二重にならず、画像が空にならない", from >= 0 && after.every((frame) => frame.users.length === 1 && frame.users[0]!.images === 2 && frame.users[0]!.blank === 0), JSON.stringify(after.map((frame) => frame.users)));
    const flags = after.map((frame) => frame.users[0]?.sending);
    run.check("送信中から通常へは、1回だけ変わる", flags.filter((flag, index) => index > 0 && flag !== flags[index - 1]).length === 1, JSON.stringify(flags));
    run.same("記録に1通ぶんが残る", readLog(run.state, id).filter((event) => event.kind === "user_queued" || event.kind === "user").map((event) => event.kind), ["user_queued", "user"]);
    browser.screenshot("02-first-sent");

    // 画像だけの文と、送信中に続けて送る文。
    await route.reset();
    await route.hold(/\/messages/, 3000);
    await compose("", ["#2a2"]);
    browser.eval<boolean>(WATCH_SHOWN);
    submit();
    await until("画像だけの文が出る", (value) => value.users.length === 2, 3000);
    await compose("続けて送る文", []);
    submit();
    const two = await until("2通目が待ちの列に出る", (value) => value.rows.length === 1, 3000);
    run.same("画像だけの文は会話の末尾に、続きは待ちの列に、どちらも送信中で出る", { users: two.users.slice(1), rows: two.rows }, { users: [{ text: "", sending: true, images: 1, blank: 0 }], rows: [{ text: "続けて送る文", sending: true, images: 0 }] });
    browser.screenshot("03-two-sending");
    const done = await until("2通とも会話に出る", (value) => value.users.length === 3 && value.users.every((user) => !user.sending) && value.rows.length === 0, 30_000);
    run.same("送った順に並ぶ", usersOf(done), [{ text: "画像つきで最初の依頼", images: 2 }, { text: "", images: 1 }, { text: "続けて送る文", images: 0 }]);
    await run.status("done");

    // 返事の途中の送信は、待ちの列で送信中から待ちに変わる。
    await route.reset();
    await compose("ゆっくり書いて", []);
    submit();
    await run.status("running");
    await route.hold(/\/messages/, 2500);
    await compose("返事の途中の画像", ["#a3a"]);
    submit();
    const during = await until("送信中の行", (value) => value.rows.length === 1, 3000);
    run.same("返事の途中は、待ちの列に画像と一緒に送信中で出る", during.rows, [{ text: "返事の途中の画像（画像1枚）", sending: true, images: 1 }]);
    browser.screenshot("04-during-sending");
    const waiting = await until("待ちに変わる", (value) => value.rows.length === 1 && !value.rows[0]!.sending);
    run.same("受け付けられたら、同じ行が待ちになる", waiting.rows, [{ text: "返事の途中の画像（画像1枚）", sending: false, images: 1 }]);
    browser.screenshot("05-during-waiting");
    const handed = await until("会話に出る", (value) => value.rows.length === 0 && value.users.length === 5, 60_000);
    run.same("渡ったら、会話に1回だけ出る", handed.users.at(-1), { text: "返事の途中の画像", sending: false, images: 1, blank: 0 });
    await run.status("done", 60_000);

    // 失敗。サーバーが断る場合と、通信が落ちる場合。
    await route.reset();
    await run.newConversation();
    await route.hold(/\/messages/, 1500);
    await route.fail(/\/messages/);
    await compose("失敗する画像の依頼", ["#c80", "#08c"]);
    submit();
    const trying = await until("失敗の前は送信中", (value) => value.users.length === 1, 3000);
    run.check("失敗が分かるまでは送信中で出る", trying.users[0]!.sending, JSON.stringify(trying.users));
    const failed = await until("失敗が出る", (value) => value.error !== "" && value.composer.images === 2, 40_000);
    run.same("薄いまま残らず、文章と画像が入力欄に戻る", { users: failed.users, rows: failed.rows, composer: failed.composer }, { users: [], rows: [], composer: { text: "失敗する画像の依頼", images: 2 } });
    run.check("失敗の理由が出る", failed.error.includes("送信できませんでした"), failed.error);
    browser.screenshot("06-failed");
    await route.reset();
    submit();
    const again = await until("送り直すと届く", (value) => value.users.length === 1 && !value.users[0]!.sending, 30_000);
    run.same("送り直すと1通だけ出る", usersOf(again), [{ text: "失敗する画像の依頼", images: 2 }]);
    await run.status("done");

    // 文章だけの文も同じ扱いになる。
    await route.hold(/\/messages/, 2000);
    await compose("文章だけの依頼", []);
    submit();
    const plain = await until("文章だけも送信中で出る", (value) => value.users.length === 2, 3000);
    run.same("文章だけの文も、送った直後に送信中で出る", plain.users.at(-1), { text: "文章だけの依頼", sending: true, images: 0, blank: 0 });
    await until("通常の表示に変わる", (value) => value.users.length === 2 && !value.users[1]!.sending);
    await run.status("done");
    run.check("画面が横にはみ出さない", browser.eval<number>("document.documentElement.scrollWidth - innerWidth") <= 0);
    run.offline();
  } finally {
    await route.stop();
  }
}

const ATTENTION = `(() => { const b = document.querySelector('[data-testid="attention-button"]'); return b ? { count: b.dataset.count === "" ? null : Number(b.dataset.count), top: b.dataset.top, unsure: b.dataset.unsure === "true", title: document.title } : null; })()`;
const PANEL = `[...document.querySelectorAll("[data-attention-item]")].map((e) => ({ key: e.dataset.attentionItem, kind: e.dataset.attentionKind, check: e.dataset.check, href: e.querySelector("a").getAttribute("href") }))`;
const HEADER = `(() => ({ bots: Number(document.querySelector('[data-testid="attention-button"]').dataset.runningBots), kinds: [...document.querySelectorAll("[data-attention-count]")].filter((e) => e.offsetParent !== null).map((e) => e.dataset.attentionCount) }))()`;
const HEADER_LAYOUT = `(() => { const header = document.querySelector('[data-testid="attention-button"]').closest("header"); const inside = [...header.querySelectorAll("button")].every((e) => { const box = e.getBoundingClientRect(); return box.left >= 0 && box.right <= innerWidth; }); return { inside, overflow: header.scrollWidth - header.clientWidth }; })()`;
// 件数がどれも2桁で、題が長いときの見出し。数と題の文字だけを差し替えて測り、撮った後に戻す。
const CROWD_HEADER = `(() => {
  const header = document.querySelector('[data-testid="attention-button"]').closest("header");
  const title = header.querySelector('[data-part="page-title"]');
  const texts = [];
  const walk = document.createTreeWalker(header, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) texts.push(walk.currentNode);
  window.__restoreHeader = texts.map((node) => [node, node.data]);
  for (const node of texts) if (title.contains(node)) node.data = "見出しに出す長い会話の題をここに書いて読めるかを見る"; else if (/^\\d+$/.test(node.data.trim())) node.data = "88";
  const box = title.getBoundingClientRect();
  const text = title.firstChild;
  const readable = [...text.data].filter((_, i) => { const range = document.createRange(); range.setStart(text, i); range.setEnd(text, i + 1); const at = range.getBoundingClientRect(); return at.right <= box.right + 1 && at.bottom <= box.bottom + 2; }).length;
  const boxes = [header.querySelector("button"), title, ...[...header.querySelectorAll("button")].slice(1)].map((e) => e.getBoundingClientRect());
  return { readable, apart: boxes.every((one, i) => i === 0 || boxes[i - 1].right <= one.left), inside: boxes.at(-1).right <= innerWidth && header.scrollWidth <= header.clientWidth, buttons: boxes.length - 1 };
})()`;
const RESTORE_HEADER = `(() => { for (const [node, data] of window.__restoreHeader) node.data = data; return true; })()`;
const PANEL_LAYOUT = `(() => { const panel = document.querySelector('[data-part="attention-panel"]').getBoundingClientRect(); return { inside: panel.left >= -1 && panel.right <= innerWidth + 1, overflow: document.documentElement.scrollWidth - innerWidth }; })()`;
type Badge = { count: number | null; top: string; unsure: boolean; title: string } | null;
type Entry = { key: string; kind: string; check: string; href: string };

async function driveAttention(run: Run): Promise<void> {
  const { browser, state } = run;
  const projects = join(state.home, "projects");
  const main = join(projects, "demo");
  const worktree = join(projects, "demo.wt", "fix");
  mkdirSync(main, { recursive: true });
  const git = (cwd: string, ...args: string[]) => {
    const result = sh(["git", "-C", cwd, "-c", "user.name=verify", "-c", "user.email=verify@example.com", ...args]);
    if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  };
  git(main, "init", "-b", "main");
  git(main, "commit", "--allow-empty", "-m", "first");
  git(main, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(main, "worktree", "add", "-b", "fix", worktree);
  writeFileSync(join(worktree, "left.txt"), "出していない変更");
  writeFileSync(GH_ANSWER, "fail");

  browser.open("/");
  await browser.until<boolean>("入力欄が使える", COMPOSER_READY, (ready) => ready);
  await run.send(`出荷して ${projects}`);
  const id = await run.createdId();
  await run.settled();

  const mine = (entries: Entry[]) => entries.filter((entry) => entry.href.startsWith(`/c/${id}`));
  const open = async () => {
    browser.click('[data-testid="attention-button"]');
    await browser.until<boolean>("一覧が開く", `document.querySelector('[data-part="attention-panel"]') !== null`, (value) => value);
    await sleep(500);
  };
  const close = async () => {
    browser.press("Escape");
    await browser.until<boolean>("一覧が閉じる", `document.querySelector('[data-part="attention-panel"]') === null`, (value) => value);
  };
  const entries = async (what: string, accept: (mine: Entry[]) => boolean, timeoutMs = 15_000) => mine(await browser.until<Entry[]>(what, PANEL, (value) => accept(mine(value)), timeoutMs));
  const kindsOf = (list: Entry[]) => list.map((entry) => entry.kind);

  await open();
  const first = await entries("終わった仕事が3件出る", (list) => list.length === 3 && list.every((entry) => entry.check !== "pending"), 20_000);
  run.same("PR にしていない変更、PR、確認待ちの順に出る", kindsOf(first), ["unshipped", "pr", "review"]);
  run.same("gh が失敗したら、PR は確かめられないとして残る", first.find((entry) => entry.kind === "pr")?.check, "unknown");
  browser.screenshot("01-panel");
  await close();

  await run.newConversation();
  const badge = await browser.until<Badge>("会話を開いていない画面でも数が出る", ATTENTION, (value) => (value?.count ?? 0) >= 3);
  run.same("広い画面では、見出しに種類ごとの数が並ぶ", browser.eval<string[]>(`[...document.querySelectorAll("[data-attention-count]")].filter((e) => e.offsetParent !== null).map((e) => e.dataset.attentionCount)`).slice(-3), ["unshipped", "pr", "review"]);
  run.check("タブの題にも数が出る", badge!.title.startsWith(`(${badge!.count}) `), badge!.title);
  run.check("一覧の行に印が出る", browser.eval<boolean>(`document.querySelector('[data-conversation-link="${id}"] [data-attention-mark]') !== null`));
  browser.screenshot("02-home");
  browser.open("/bots");
  await browser.until<Badge>("bot の一覧の画面でも数が出る", ATTENTION, (value) => (value?.count ?? 0) >= 3);
  run.check("bot の一覧の画面でも数が出る", true);

  browser.open(`/c/${id}`);
  await browser.until<Badge>("読み込み直しても残る", ATTENTION, (value) => (value?.count ?? 0) >= 3);
  await open();
  await entries("会話を開いて読んでも3件のまま", (list) => list.length === 3);
  run.check("会話を開いて読んだだけでは消えない", true);
  browser.click(`[data-attention-item="review:${id}"] [data-testid="attention-ack"]`);
  await entries("対応済みにした確認待ちだけが消える", (list) => list.length === 2);
  run.same("対応済みは、押した1件だけに効く", kindsOf(await entries("残りの2件", (list) => list.length === 2)), ["unshipped", "pr"]);
  await close();

  await restartServer(state, () => {});
  browser.open("/");
  await browser.until<Badge>("立て直した後", ATTENTION, (value) => (value?.count ?? 0) >= 2);
  await open();
  run.same("立て直しても残り、対応済みは戻らない", kindsOf(await entries("立て直し後の一覧", (list) => list.length === 2)), ["unshipped", "pr"]);

  for (const [width, height, name] of [[390, 700, "narrow"], [900, 800, "middle"]] as const) {
    browser.viewport(width, height, 2);
    await sleep(500);
    const layout = browser.eval<{ inside: boolean; overflow: number }>(PANEL_LAYOUT);
    run.check(`幅${width}pxで一覧が画面に収まる`, layout.inside && layout.overflow <= 0, JSON.stringify(layout));
    browser.screenshot(`03-${name}-panel`);
    await close();
    browser.screenshot(`03-${name}-header`);
    // 検証用の過去の会話の分もあるので、自分の会話の2種類が含まれることを見る。
    const shown = browser.eval<string[]>(`[...document.querySelectorAll("[data-attention-count]")].filter((e) => e.offsetParent !== null).map((e) => e.dataset.attentionCount)`);
    run.check(`幅${width}pxの見出しにも、種類ごとの数が出る`, ["unshipped", "pr"].every((kind) => shown.includes(kind)), `種類ごとの枠 ${shown.join(",")}`);
    await open();
  }
  browser.viewport(1440, 900);
  browser.eval(`document.documentElement.classList.toggle("dark", true)`);
  await sleep(400);
  browser.screenshot("03-wide-dark");
  browser.eval(`document.documentElement.classList.toggle("dark", false)`);
  await close();

  const before = browser.eval<Badge>(ATTENTION)!.count;
  browser.abortRequests("/api/attention");
  const unsure = await browser.until<Badge>("一覧を読めない", ATTENTION, (value) => value?.unsure === true);
  run.same("読めない間は、前の数を出したまま確かめられないと出す", unsure!.count, before);
  browser.screenshot("04-unsure");
  browser.restoreRequests();
  await browser.until<Badge>("読めるようになる", ATTENTION, (value) => value?.unsure === false);

  await run.newConversation();
  await run.send("失敗する仕事を頼む");
  const broken = await run.createdId();
  await run.settled();
  const failed = await browser.until<Badge>("失敗がいちばん上になる", ATTENTION, (value) => value?.top === "failed");
  run.check("失敗は、ほかの何より先に出る", failed !== null && browser.eval<boolean>(`document.querySelector('[data-conversation-link="${broken}"] [data-attention-mark="failed"]') !== null`));
  browser.screenshot("05-failed");

  // 対応待ちと実行中の数が同時に出る状態。ほかの bot が動いていても、前の分は残る。
  await run.newConversation();
  await run.send("3体に頼む");
  await run.createdId();
  const both = await browser.until<{ bots: number; kinds: string[] }>("実行中の数と対応待ちが同時に出る", HEADER, (value) => value.bots === 3, 30_000);
  run.check("bot が動いていても、終わった仕事の数は残る", ["failed", "unshipped", "pr"].every((kind) => both.kinds.includes(kind)), JSON.stringify(both));
  for (const [width, height, name] of [[390, 700, "narrow"], [1440, 900, "wide"]] as const) {
    browser.viewport(width, height, 2);
    await sleep(500);
    const layout = browser.eval<{ inside: boolean; overflow: number }>(HEADER_LAYOUT);
    run.check(`幅${width}pxで、実行中の数と対応待ちが画面に収まる`, layout.inside && layout.overflow <= 0, JSON.stringify(layout));
    browser.screenshot(`05-${name}-running`);
    const crowded = browser.eval<{ readable: number; apart: boolean; inside: boolean; buttons: number }>(CROWD_HEADER);
    browser.screenshot(`05-${name}-crowded`);
    browser.eval<boolean>(RESTORE_HEADER);
    run.check(`幅${width}pxで、件数がどれも2桁でも、アクティビティと重ならず題が8文字以上読める`, crowded.buttons === 3 && crowded.apart && crowded.inside && crowded.readable >= 8, JSON.stringify(crowded));
    await open();
    browser.screenshot(`05-${name}-running-panel`);
    await close();
  }
  await run.settled(150_000);

  // gh の聞き直しは60秒おき。
  writeFileSync(GH_ANSWER, JSON.stringify({ state: "MERGED", headRefOid: "0".repeat(40) }));
  rmSync(worktree, { recursive: true, force: true });
  await open();
  // 返事と bot の確認待ちは、片付けでは消えない。
  await browser.until<Entry[]>("マージと worktree の片付けで消える", PANEL, (value) => !value.some((entry) => entry.kind === "pr" || entry.kind === "unshipped"), 100_000);
  run.check("PR がマージされ、worktree が消えると、対応待ちから消える", true);
  browser.screenshot("06-resolved");
  await close();
  run.noErrors();
  run.offline();
}

async function drive(names: string[]): Promise<boolean> {
  const state = readState();
  guard(state);
  const features = names.length === 0 || names.includes("all") ? [...FEATURES] : names;
  const unknown = features.filter((name) => !(FEATURES as readonly string[]).includes(name));
  if (unknown.length > 0) die(`知らない機能: ${unknown.join(", ")}（使えるのは ${FEATURES.join(", ")}, all）`);

  const checks: Check[] = [];
  const retried: Array<{ feature: string; interfaceChanges: number; failedSteps: string[] }> = [];
  for (const feature of features as Feature[]) {
    for (let attempt = 1; ; attempt++) {
      const watch = new NetworkWatch();
      const run = new Run(state, feature);
      try {
        run.browser.viewport(1440, 900);
        await DRIVERS[feature](run);
      } catch (error) {
        run.check("最後まで通す", false, String(error));
        try {
          run.browser.screenshot("99-failed");
          run.check("外れたときのページの通信（診断）", false, JSON.stringify(run.browser.eval<unknown>(PAGE_DIAGNOSTICS)));
        } catch {
          console.log(`失敗した画面を撮れなかった（${feature}）`);
        }
      }
      const interfaceChanges = watch.stop();
      const failedSteps = run.checks.filter((check) => !check.ok).map((check) => check.step);
      const networkMoved = interfaceChanges > 0 || run.browser.networkErrors > 0;
      if (failedSteps.length > 0 && networkMoved && attempt < FEATURE_ATTEMPTS) {
        console.log(`RETRY ${feature} / ネットワークのインターフェースが変わった間に外れたので、この機能を最初からやり直す（変化${interfaceChanges}回）`);
        retried.push({ feature, interfaceChanges, failedSteps });
        continue;
      }
      checks.push(...run.checks);
      break;
    }
  }

  const reportFile = join(state.evidenceDir, "report.json");
  const earlier = existsSync(reportFile) ? (JSON.parse(readFileSync(reportFile, "utf8")) as { checks: Check[] }).checks : [];
  const merged = [...earlier.filter((check) => !features.includes(check.feature)), ...checks];
  const earlierRetried = existsSync(reportFile) ? ((JSON.parse(readFileSync(reportFile, "utf8")) as { retried?: typeof retried }).retried ?? []) : [];
  writeFileSync(
    reportFile,
    JSON.stringify({ url: state.url, startedAt: state.startedAt, writtenAt: new Date().toISOString(), retried: [...earlierRetried, ...retried], checks: merged }, null, 2),
  );
  const failed = checks.filter((check) => !check.ok);
  console.log(`drive: ${checks.length - failed.length}/${checks.length} が通った。証拠 ${state.evidenceDir}`);
  return failed.length === 0;
}

async function cleanup(): Promise<void> {
  if (!existsSync(STATE_FILE)) {
    console.log("cleanup: 片付けるものが無い");
    return;
  }
  const state = JSON.parse(readFileSync(STATE_FILE, "utf8")) as State;
  sh(["agent-browser", "--session", state.session, "close"], { timeoutMs: 20_000 });
  await stopProcess(state.pid, "src/server/index.ts");
  await stopProcess(state.sitePid, "site-fixture.ts");
  for (const file of ["server.log", "site.log", "fake-claude.log"]) {
    if (existsSync(join(state.runDir, file)) && existsSync(state.evidenceDir)) cpSync(join(state.runDir, file), join(state.evidenceDir, file));
  }
  rmSync(state.runDir, { recursive: true, force: true });
  const kept = existsSync(state.evidenceDir) ? readdirSync(state.evidenceDir).filter((file) => statSync(join(state.evidenceDir, file)).size > 0) : [];
  console.log(`cleanup: サーバー（pid ${state.pid}）と ${state.runDir} を片付けた`);
  console.log(`  証拠は残っている: ${state.evidenceDir}（${kept.length}ファイル）`);
  if (kept.length === 0) die("証拠が残っていない");
}

const [command, ...rest] = process.argv.slice(2);
switch (command) {
  case "launch":
    await launch();
    break;
  case "doctor":
    process.exit((await doctor()) ? 0 : 1);
    break;
  case "drive":
    process.exit((await drive(rest)) ? 0 : 1);
    break;
  case "cleanup":
    await cleanup();
    break;
  case "all": {
    await launch();
    let ok = false;
    try {
      ok = (await doctor()) && (await drive(rest));
    } finally {
      await cleanup();
    }
    process.exit(ok ? 0 : 1);
    break;
  }
  default:
    console.error(`使い方: bun ${join(".claude", "skills", "verify-cos", "scripts", "cos-verify.ts")} <launch|doctor|drive [${FEATURES.join("|")}|all]|cleanup|all>`);
    process.exit(2);
}
