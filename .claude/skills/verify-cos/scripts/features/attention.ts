import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Fit } from "../lib/page.ts";
import { GH_ANSWER } from "../lib/place.ts";
import { sh, sleep } from "../lib/process.ts";
import { Run } from "../lib/run.ts";
import { restartServer } from "../lib/server.ts";
import { probe } from "../lib/browser.ts";

const ATTENTION = probe<Badge>(`(() => { const b = document.querySelector('[data-testid="attention-button"]'); return b ? { count: b.dataset.count === "" ? null : Number(b.dataset.count), top: b.dataset.top, unsure: b.dataset.unsure === "true", title: document.title } : null; })()`);
const PANEL = probe<Entry[]>(`[...document.querySelectorAll("[data-attention-item]")].map((e) => ({ key: e.dataset.attentionItem, kind: e.dataset.attentionKind, check: e.dataset.check, href: e.querySelector("a").getAttribute("href") }))`);
const KINDS = probe<string[]>(`[...document.querySelectorAll("[data-attention-count]")].filter((e) => e.offsetParent !== null).map((e) => e.dataset.attentionCount)`);
const HEADER = probe<{ bots: number; kinds: string[] }>(`(() => ({ bots: Number(document.querySelector('[data-testid="attention-button"]').dataset.runningBots), kinds: ${KINDS} }))()`);
const HEADER_LAYOUT = probe<Fit>(`(() => { const header = document.querySelector('[data-testid="attention-button"]').closest("header"); const inside = [...header.querySelectorAll("button")].every((e) => { const box = e.getBoundingClientRect(); return box.left >= 0 && box.right <= innerWidth; }); return { inside, overflow: header.scrollWidth - header.clientWidth }; })()`);
// 件数がどれも2桁で、題が長いときの見出し。数と題の文字だけを差し替えて測り、撮った後に戻す。
const CROWD_HEADER = probe<{ readable: number; apart: boolean; inside: boolean; buttons: number }>(`(() => {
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
})()`);
const RESTORE_HEADER = probe<boolean>(`(() => { for (const [node, data] of window.__restoreHeader) node.data = data; return true; })()`);
const PANEL_LAYOUT = probe<Fit>(`(() => { const panel = document.querySelector('[data-part="attention-panel"]').getBoundingClientRect(); return { inside: panel.left >= -1 && panel.right <= innerWidth + 1, overflow: document.documentElement.scrollWidth - innerWidth }; })()`);
type Badge = { count: number | null; top: string; unsure: boolean; title: string } | null;
type Entry = { key: string; kind: string; check: string; href: string };

const kindsOf = (list: Entry[]) => list.map((entry) => entry.kind);

// 対応待ちの一覧。検証用の過去の会話の分も出るので、行は自分の会話の物だけを読む。
class Panel {
  constructor(
    readonly run: Run,
    readonly id: string,
  ) {}

  async open(): Promise<void> {
    const { browser } = this.run;
    browser.click('[data-testid="attention-button"]');
    await browser.untilTrue("一覧が開く", `document.querySelector('[data-part="attention-panel"]') !== null`);
    await sleep(500);
  }

  async close(): Promise<void> {
    const { browser } = this.run;
    browser.press("Escape");
    await browser.untilTrue("一覧が閉じる", `document.querySelector('[data-part="attention-panel"]') === null`);
  }

  async entries(what: string, accept: (mine: Entry[]) => boolean, timeoutMs = 15_000): Promise<Entry[]> {
    const mine = (entries: Entry[]) => entries.filter((entry) => entry.href.startsWith(`/c/${this.id}`));
    return mine(await this.run.browser.until(what, PANEL, (value) => accept(mine(value)), timeoutMs));
  }
}

function leaveUnshippedWork(home: string): { projects: string; worktree: string } {
  const projects = join(home, "projects");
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
  return { projects, worktree };
}

async function listFinished(panel: Panel): Promise<void> {
  const { run } = panel;
  const { browser } = run;
  await panel.open();
  const first = await panel.entries("終わった仕事が3件出る", (list) => list.length === 3 && list.every((entry) => entry.check !== "pending"), 20_000);
  run.same("PR にしていない変更、PR、確認待ちの順に出る", kindsOf(first), ["unshipped", "pr", "review"]);
  run.same("gh が失敗したら、PR は確かめられないとして残る", first.find((entry) => entry.kind === "pr")?.check, "unknown");
  browser.screenshot("01-panel");
  await panel.close();
}

async function countOutside(panel: Panel): Promise<void> {
  const { run, id } = panel;
  const { browser } = run;
  await run.newConversation();
  const badge = await browser.until("会話を開いていない画面でも数が出る", ATTENTION, (value) => (value?.count ?? 0) >= 3);
  run.same("広い画面では、見出しに種類ごとの数が並ぶ", browser.eval(KINDS).slice(-3), ["unshipped", "pr", "review"]);
  run.check("タブの題にも数が出る", badge!.title.startsWith(`(${badge!.count}) `), badge!.title);
  run.check("一覧の行に印が出る", browser.eval<boolean>(`document.querySelector('[data-conversation-link="${id}"] [data-attention-mark]') !== null`));
  browser.screenshot("02-home");
  browser.open("/bots");
  await browser.until("bot の一覧の画面でも数が出る", ATTENTION, (value) => (value?.count ?? 0) >= 3);
  run.check("bot の一覧の画面でも数が出る", true);
}

async function acknowledge(panel: Panel): Promise<void> {
  const { run, id } = panel;
  const { browser } = run;
  browser.open(`/c/${id}`);
  await browser.until("読み込み直しても残る", ATTENTION, (value) => (value?.count ?? 0) >= 3);
  await panel.open();
  await panel.entries("会話を開いて読んでも3件のまま", (list) => list.length === 3);
  run.check("会話を開いて読んだだけでは消えない", true);
  browser.click(`[data-attention-item="review:${id}"] [data-testid="attention-ack"]`);
  await panel.entries("対応済みにした確認待ちだけが消える", (list) => list.length === 2);
  run.same("対応済みは、押した1件だけに効く", kindsOf(await panel.entries("残りの2件", (list) => list.length === 2)), ["unshipped", "pr"]);
  await panel.close();
}

async function keepAfterRestart(panel: Panel): Promise<void> {
  const { run } = panel;
  const { browser, state } = run;
  await restartServer(state);
  browser.open("/");
  await browser.until("立て直した後", ATTENTION, (value) => (value?.count ?? 0) >= 2);
  await panel.open();
  run.same("立て直しても残り、対応済みは戻らない", kindsOf(await panel.entries("立て直し後の一覧", (list) => list.length === 2)), ["unshipped", "pr"]);

  for (const [width, height, name] of [[390, 700, "narrow"], [900, 800, "middle"]] as const) {
    browser.viewport(width, height, 2);
    await sleep(500);
    const layout = browser.eval(PANEL_LAYOUT);
    run.check(`幅${width}pxで一覧が画面に収まる`, layout.inside && layout.overflow <= 0, JSON.stringify(layout));
    browser.screenshot(`03-${name}-panel`);
    await panel.close();
    browser.screenshot(`03-${name}-header`);
    // 検証用の過去の会話の分もあるので、自分の会話の2種類が含まれることを見る。
    const shown = browser.eval(KINDS);
    run.check(`幅${width}pxの見出しにも、種類ごとの数が出る`, ["unshipped", "pr"].every((kind) => shown.includes(kind)), `種類ごとの枠 ${shown.join(",")}`);
    await panel.open();
  }
  browser.viewport(1440, 900);
  browser.dark(true);
  await sleep(400);
  browser.screenshot("03-wide-dark");
  browser.dark(false);
  await panel.close();
}

async function loseList(run: Run): Promise<void> {
  const { browser } = run;
  const before = browser.eval(ATTENTION)!.count;
  browser.abortRequests("/api/attention");
  const unsure = await browser.until("一覧を読めない", ATTENTION, (value) => value?.unsure === true);
  run.same("読めない間は、前の数を出したまま確かめられないと出す", unsure!.count, before);
  browser.screenshot("04-unsure");
  browser.restoreRequests();
  await browser.until("読めるようになる", ATTENTION, (value) => value?.unsure === false);
}

async function putFailureFirst(run: Run): Promise<void> {
  const { browser } = run;
  const broken = await run.startConversation("失敗する仕事を頼む");
  await run.settled();
  const failed = await browser.until("失敗がいちばん上になる", ATTENTION, (value) => value?.top === "failed");
  run.check("失敗は、ほかの何より先に出る", failed !== null && browser.eval<boolean>(`document.querySelector('[data-conversation-link="${broken}"] [data-attention-mark="failed"]') !== null`));
  browser.screenshot("05-failed");
}

async function countWithRunning(panel: Panel): Promise<void> {
  const { run } = panel;
  const { browser } = run;
  // 対応待ちと実行中の数が同時に出る状態。ほかの bot が動いていても、前の分は残る。
  await run.startConversation("3体に頼む");
  const both = await browser.until("実行中の数と対応待ちが同時に出る", HEADER, (value) => value.bots === 3, 30_000);
  run.check("bot が動いていても、終わった仕事の数は残る", ["failed", "unshipped", "pr"].every((kind) => both.kinds.includes(kind)), JSON.stringify(both));
  for (const [width, height, name] of [[390, 700, "narrow"], [1440, 900, "wide"]] as const) {
    browser.viewport(width, height, 2);
    await sleep(500);
    const layout = browser.eval(HEADER_LAYOUT);
    run.check(`幅${width}pxで、実行中の数と対応待ちが画面に収まる`, layout.inside && layout.overflow <= 0, JSON.stringify(layout));
    browser.screenshot(`05-${name}-running`);
    const crowded = browser.eval(CROWD_HEADER);
    browser.screenshot(`05-${name}-crowded`);
    browser.eval(RESTORE_HEADER);
    run.check(`幅${width}pxで、件数がどれも2桁でも、アクティビティと重ならず題が8文字以上読める`, crowded.buttons === 3 && crowded.apart && crowded.inside && crowded.readable >= 8, JSON.stringify(crowded));
    await panel.open();
    browser.screenshot(`05-${name}-running-panel`);
    await panel.close();
  }
  await run.settled(150_000);
}

async function resolve(panel: Panel, worktree: string): Promise<void> {
  const { run } = panel;
  const { browser } = run;
  // gh の聞き直しは60秒おき。
  writeFileSync(GH_ANSWER, JSON.stringify({ state: "MERGED", headRefOid: "0".repeat(40) }));
  rmSync(worktree, { recursive: true, force: true });
  await panel.open();
  // 返事と bot の確認待ちは、片付けでは消えない。
  await browser.until("マージと worktree の片付けで消える", PANEL, (value) => !value.some((entry) => entry.kind === "pr" || entry.kind === "unshipped"), 100_000);
  run.check("PR がマージされ、worktree が消えると、対応待ちから消える", true);
  browser.screenshot("06-resolved");
  await panel.close();
}

export async function driveAttention(run: Run): Promise<void> {
  const { projects, worktree } = leaveUnshippedWork(run.state.home);
  await run.openHome();
  await run.send(`出荷して ${projects}`);
  const panel = new Panel(run, await run.createdId());
  await run.settled();

  await listFinished(panel);
  await countOutside(panel);
  await acknowledge(panel);
  await keepAfterRestart(panel);
  await loseList(run);
  await putFailureFirst(run);
  await countWithRunning(panel);
  await resolve(panel, worktree);
  run.noErrors();
  run.offline();
}
