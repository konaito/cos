#!/usr/bin/env bun
// 会話を開くまでの時間と受け取る量を、変更の前と後の checkout で交互に測る。
// 使い方: bun measure-open.ts <前の checkout> <後の checkout> [組み合わせを確かめる古いサーバーの checkout]
// どの checkout も、先に bun install と bun run build を済ませておく。本物の記録とサーバーには触らない。
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { heavyConversation, HEAVY_END, INPUT_END, OUTPUT_END, OWN_TOOL } from "./heavy.ts";
import { writeSeed } from "./seed.ts";
import { startSlowRoute, type SlowRoute } from "./slow-route.ts";

const [beforeArg, afterArg, oldServerArg] = process.argv.slice(2);
if (!beforeArg || !afterArg) throw new Error("前と後の checkout を渡す");
const [before, after] = [resolve(beforeArg), resolve(afterArg)];
const RUNS = 6;
const KBPS = 2000;
const DELAY_MS = 60;
const EVENTS = /\/events/;
const root = mkdtempSync(join(tmpdir(), "cos-measure-open-"));
const cleanups: (() => unknown)[] = [() => rmSync(root, { recursive: true, force: true })];

function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const { port } = probe;
  void probe.stop(true);
  return port!;
}

async function startServer(name: string, checkout: string): Promise<string> {
  const home = join(root, name);
  mkdirSync(join(home, "space"), { recursive: true });
  writeSeed(home, heavyConversation("c-heavy", "重い会話"));
  writeSeed(home, { ...heavyConversation("c-other", "別の会話"), events: heavyConversation("c-other", "別の会話").events.slice(0, 2) });
  const port = freePort();
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COS_")));
  const server = Bun.spawn(["bun", "run", "src/server/index.ts"], {
    cwd: checkout,
    env: { ...inherited, COS_HOME: home, COS_SPACE: join(home, "space"), COS_PORT: String(port), COS_PROFILE: "none", COS_BASH_GUARD: "", CAM_HOME: join(root, "cam"), CLAUDE_CONFIG_DIR: join(root, "claude") },
    stdout: "ignore",
    stderr: "ignore",
  });
  cleanups.push(() => server.kill());
  const url = `http://127.0.0.1:${port}`;
  for (let left = 60; ; left--) {
    if (await fetch(`${url}/api/state`).then((response) => response.ok, () => false)) return url;
    if (left === 0) throw new Error(`${name} のサーバーが立たない`);
    await Bun.sleep(150);
  }
}

class Page {
  private readonly session = `cos-measure-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
  constructor(readonly route: SlowRoute) {
    cleanups.push(() => this.ab("close"));
  }
  async ab(...args: string[]): Promise<string> {
    const child = Bun.spawn(["agent-browser", "--session", this.session, ...args], { stdout: "pipe", stderr: "pipe" });
    const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`agent-browser ${args[0]}: ${error || out}`);
    return out;
  }
  async eval<T>(expression: string): Promise<T> {
    return JSON.parse(JSON.parse(await this.ab("eval", `JSON.stringify(${expression})`)) as string) as T;
  }
  async until<T>(expression: string, accept: (value: T) => boolean): Promise<T> {
    for (let left = 150; ; left--) {
      const value = await this.eval<T>(expression);
      if (accept(value)) return value;
      if (left === 0) throw new Error(`成り立たない: ${expression.slice(0, 120)} 最後の値 ${JSON.stringify(value)}`);
      await Bun.sleep(200);
    }
  }
  async go(id: string, text: string): Promise<{ ms: number; skeleton: boolean }> {
    await this.eval(`(() => {
      const watch = (window.__open = { ms: null, skeleton: false });
      const from = performance.now();
      document.querySelector('[data-conversation-link="${id}"]').click();
      const look = () => {
        const root = document.querySelector('[data-conversation-id="${id}"]');
        if (document.querySelector('[data-slot="aui_thread-history-skeleton"]')) watch.skeleton = true;
        if (root?.textContent.includes(${JSON.stringify(text)})) watch.ms = Math.round(performance.now() - from);
        else setTimeout(look, 10);
      };
      look();
      return true;
    })()`);
    const { ms, skeleton } = await this.until<{ ms: number | null; skeleton: boolean }>("window.__open", (value) => value.ms !== null);
    return { ms: ms!, skeleton };
  }
}

type Sample = { firstMs: number; firstBytes: number; backMs: number; backBytes: number; backSkeleton: boolean };

async function sample(page: Page): Promise<Sample> {
  await page.ab("open", "about:blank");
  page.route.reset();
  await page.ab("open", `${page.route.url}/`);
  await page.until<number>(`document.querySelectorAll("[data-conversation-link]").length`, (count) => count === 2);
  const first = await page.go("c-heavy", HEAVY_END);
  await Bun.sleep(300);
  const firstBytes = page.route.received(EVENTS);
  await page.go("c-other", "別の会話");
  await Bun.sleep(300);
  page.route.reset();
  const back = await page.go("c-heavy", HEAVY_END);
  await Bun.sleep(300);
  return { firstMs: first.ms, firstBytes, backMs: back.ms, backBytes: page.route.received(EVENTS), backSkeleton: back.skeleton };
}

const summary = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  return `中央値 ${sorted[sorted.length >> 1]}（${sorted[0]}〜${sorted.at(-1)}、${sorted.length}回）`;
};

async function alternate(a: string, b: string, runs: number): Promise<{ name: string; samples: Sample[] }[]> {
  const sides = [
    { name: "前", page: new Page(startSlowRoute({ target: a, web: join(before, "dist/web"), kbps: KBPS, delayMs: DELAY_MS })), samples: [] as Sample[] },
    { name: "後", page: new Page(startSlowRoute({ target: b, web: join(after, "dist/web"), kbps: KBPS, delayMs: DELAY_MS })), samples: [] as Sample[] },
  ];
  for (let run = 0; run < runs; run++) for (const side of sides) side.samples.push(await sample(side.page));
  return sides;
}

// 絞った回線とブラウザは組ごとに別なので、2組を同時に流しても帯域は取り合わない。
async function compareBrowsers(a: string, b: string): Promise<void> {
  const groups = await Promise.all([alternate(a, b, Math.ceil(RUNS / 2)), alternate(a, b, Math.floor(RUNS / 2))]);
  for (const [index, { name }] of groups[0]!.entries()) {
    const samples = groups.flatMap((sides) => sides[index]!.samples);
    console.log(`${name} 初めて開く ms: ${summary(samples.map((s) => s.firstMs))}`);
    console.log(`${name} 初めて開く byte: ${summary(samples.map((s) => s.firstBytes))}`);
    console.log(`${name} 戻る ms: ${summary(samples.map((s) => s.backMs))} / 骨組みが出た ${samples.filter((s) => s.backSkeleton).length}回`);
    console.log(`${name} 戻る byte: ${summary(samples.map((s) => s.backBytes))}`);
  }
}

async function readAll(url: string, end: string): Promise<number> {
  const from = performance.now();
  const abort = new AbortController();
  const response = await fetch(url, { signal: abort.signal });
  const decoder = new TextDecoder();
  let tail = "";
  for await (const chunk of response.body!) {
    tail = tail.slice(-200) + decoder.decode(chunk, { stream: true });
    if (tail.includes(end)) break;
  }
  abort.abort();
  return Math.round(performance.now() - from);
}

// 量と本数のどちらが効くかを、同じ回線で分ける。
async function splitCause(target: string): Promise<void> {
  const route = startSlowRoute({ target, kbps: 12_000, delayMs: DELAY_MS });
  const events = (brief: boolean) => `${route.url}/api/conversations/c-heavy/events?after=0${brief ? "&brief=1" : ""}`;
  // 番号が控えに無いと、サーバーは始めから流す。最後の番号を渡して、中身の無い接続にする。
  const atEnd = heavyConversation("c-heavy", "重い会話").events.length;
  const cases = [
    { name: "全文を1本", brief: false, others: 0, idle: 0 },
    { name: "省いた形を1本", brief: true, others: 0, idle: 0 },
    { name: "全文を1本＋中身の無い接続5本", brief: false, others: 0, idle: 5 },
    { name: "全文を4本", brief: false, others: 3, idle: 0 },
    { name: "省いた形を4本", brief: true, others: 3, idle: 0 },
  ].map((one) => ({ ...one, ms: [] as number[] }));
  for (let run = 0; run < RUNS; run++) {
    for (const one of cases) {
      const idle = new AbortController();
      await Promise.all(Array.from({ length: one.idle }, () => fetch(`${route.url}/api/conversations/c-heavy/events?after=${atEnd}`, { signal: idle.signal })));
      const all = await Promise.all(Array.from({ length: one.others + 1 }, () => readAll(events(one.brief), '"run_finished"')));
      one.ms.push(Math.max(...all));
      idle.abort();
    }
  }
  for (const { name, ms } of cases) console.log(`切り分け（12Mbps）${name} ms: ${summary(ms)}`);
}

async function pair(name: string, target: string, web: string): Promise<void> {
  const page = new Page(startSlowRoute({ target, web: join(web, "dist/web"), kbps: KBPS, delayMs: DELAY_MS }));
  await page.ab("open", `${page.route.url}/`);
  await page.until<number>(`document.querySelectorAll("[data-conversation-link]").length`, (count) => count === 2);
  await page.go("c-heavy", HEAVY_END);
  await page.eval(`(document.querySelector('[data-tool-id="${OWN_TOOL}"] button').click(), true)`);
  await page.until<boolean>(`(() => { const text = document.querySelector('[data-tool-id="${OWN_TOOL}"]').textContent; return text.includes("${INPUT_END}") && text.includes("${OUTPUT_END}"); })()`, (ok) => ok);
  console.log(`組み合わせ ${name}: 会話が出て、道具の全文が読めた（受け取り ${page.route.received(EVENTS)}byte、全文の取り寄せ ${page.route.requests(/\/tools\//).length}回）`);
}

try {
  const [a, b, old] = await Promise.all([startServer("before", before), startServer("after", after), oldServerArg ? startServer("old", resolve(oldServerArg)) : undefined]);
  await Promise.all([
    compareBrowsers(a, b),
    splitCause(b),
    pair("古い画面と新しいサーバー", b, before),
    ...(old ? [pair("新しい画面と古いサーバー", old, after)] : []),
  ]);
} finally {
  for (const cleanup of cleanups.reverse()) await cleanup();
}
process.exit(0);
