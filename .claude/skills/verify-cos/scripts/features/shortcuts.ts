import type { AttentionState } from "../../../../../src/shared/attention.ts";
import type { ConversationSummary } from "../../../../../src/shared/protocol.ts";
import { probe } from "../lib/browser.ts";
import { COMPOSER_READY, DRAFT, INPUT } from "../lib/page.ts";
import { sleep } from "../lib/process.ts";
import type { Run } from "../lib/run.ts";
import { api } from "../lib/server.ts";

const SEARCH = '[data-slot="aui_thread-list-search"] input';
const ACK = '[data-testid="attention-ack-here"]';
const PATH = probe<string>("location.pathname");
const LISTED = probe<string[]>(`[...document.querySelectorAll('[data-slot="aui_thread-list-item"]')].map((e) => "/c/" + e.dataset.conversationLink)`);
const SEARCH_FOCUSED = `document.activeElement === document.querySelector('${SEARCH}')`;
const SIDEBAR = probe<string | null>(`document.querySelector('[data-slot="sidebar"][data-state]')?.dataset.state ?? null`);
const SHEET = `document.querySelector('[data-slot="sidebar"][data-mobile="true"]') !== null`;
const PANEL = `document.querySelector('[data-part="attention-panel"]') !== null`;
const ACK_SHOWN = `document.querySelector('${ACK}') !== null`;
const ACK_TITLE = probe<string>(`document.querySelector('${ACK}').title`);
// 押しっぱなしと変換中のキーは agent-browser で作れないので、ページに作り物のイベントを送る。
const synthetic = (key: string, more: string) => `(dispatchEvent(new KeyboardEvent("keydown", { key: "${key}", bubbles: true, cancelable: true, ${more} })), true)`;

async function arrive(run: Run, what: string, path: string): Promise<void> {
  await run.browser.until<string>(what, PATH, (value) => value === path).catch(() => {});
  run.same(what, run.browser.eval(PATH), path);
}

async function stays(run: Run, what: string, key: string): Promise<void> {
  const before = run.browser.eval(PATH);
  run.browser.press(key);
  await sleep(500);
  run.same(what, run.browser.eval(PATH), before);
}

async function holds(run: Run, what: string, expression: string): Promise<void> {
  await run.browser.untilTrue(what, expression, 5000).catch(() => {});
  run.check(what, run.browser.eval<boolean>(expression));
}

const visit = async (run: Run, path: string) => {
  run.browser.click(`a[data-conversation-link="${path.slice(3)}"]`);
  await arrive(run, `${path} をクリックで開く`, path);
};

// Ctrl を押したまま Tab を打ち、行き先を順に確かめる。back は Shift も押して打つ回。
async function walk(run: Run, what: string, steps: { to: string; back?: boolean }[]): Promise<void> {
  run.browser.keydown("Control");
  for (const [index, { to, back }] of steps.entries()) {
    if (back) run.browser.keydown("Shift");
    run.browser.press("Tab");
    await arrive(run, `${what}（${index + 1}回目）`, to);
    if (back) run.browser.keyup("Shift");
  }
  run.browser.keyup("Control");
}

const GROUPS = probe<string[]>(`[...document.querySelectorAll('[data-thread-group]')].map((e) => e.dataset.threadGroup)`);

// 開いた会話は未読が消えると別の見出しへ移るので、並びが動かなくなってから読む。
async function settledList(run: Run): Promise<string[]> {
  await run.browser.until<string[]>("印のある会話が要確認に上がる", GROUPS, (value) => value[0] === "attention");
  let listed = run.browser.eval(LISTED);
  for (;;) {
    await sleep(1500);
    const now = run.browser.eval(LISTED);
    if (JSON.stringify(now) === JSON.stringify(listed)) return now;
    listed = now;
  }
}

async function order(run: Run): Promise<void> {
  const { browser } = run;
  await run.openHome();
  await browser.until<string[]>("一覧が出る", LISTED, (value) => value.length >= 8);
  const listed = await settledList(run);
  browser.fill(INPUT, "書きかけの文");

  browser.press("Meta+2");
  await arrive(run, "⌘2 で上から2番目が開く", listed[1]!);
  const moved = await settledList(run);
  browser.press("Meta+8");
  await arrive(run, "⌘8 で上から8番目が開く", moved[7]!);
  browser.press("Meta+o");
  await arrive(run, "⌘O で新しい会話が開く", "/");
  await holds(run, "⌘O の後は入力欄にカーソルがある", COMPOSER_READY);
  run.same("移って戻っても、書きかけの文が残る", browser.eval(DRAFT), "書きかけの文");

  browser.press("Meta+n");
  await holds(run, "⌘N で対応待ちの一覧が開く", PANEL);
  run.same("⌘N では会話が変わらない", browser.eval(PATH), "/");
  browser.screenshot("01-attention");
  browser.press("Meta+o");
  await holds(run, "一覧を開いたままの ⌘O は、一覧を閉じて入力欄に移る", `!(${PANEL}) && ${COMPOSER_READY}`);

  const [a, b, c] = [listed[0]!, listed[1]!, listed[2]!];
  await visit(run, a);
  await visit(run, b);
  await visit(run, c);
  await walk(run, "Ctrl を押したまま Tab で古いほうへ", [{ to: b }, { to: a }]);
  await walk(run, "離してからの Ctrl+Tab は直前の会話へ", [{ to: c }]);
  await walk(run, "Ctrl+Shift+Tab は逆向きにたどる", [{ to: a }, { to: b }, { to: a, back: true }]);

  browser.press("Meta+s");
  await browser.until("⌘S でサイドバーが閉じる", SIDEBAR, (value) => value === "collapsed");
  browser.screenshot("02-closed");
  browser.press("Meta+f");
  await browser.until("⌘F でサイドバーが開く", SIDEBAR, (value) => value === "expanded");
  await holds(run, "⌘F で検索欄にフォーカスする", SEARCH_FOCUSED);
  browser.press("Meta+s");
  await browser.until("検索欄にいても ⌘S で閉じる", SIDEBAR, (value) => value === "collapsed");
  browser.press("Meta+s");
  await browser.until("もう一度の ⌘S で開く", SIDEBAR, (value) => value === "expanded");

  const title = browser.eval<string>(`document.querySelectorAll('[data-slot="aui_thread-list-item"]')[3].title`);
  browser.fill(SEARCH, title);
  await browser.until<string[]>("検索で絞れる", LISTED, (value) => value.length < 8);
  const filtered = browser.eval(LISTED);
  browser.press("Meta+1");
  await arrive(run, "絞った後の ⌘1 は、見えている1番目を開く", filtered[0]!);
  await stays(run, "その番目が無い ⌘8 では動かない", "Meta+8");
  run.browser.eval(synthetic("o", "metaKey: true, isComposing: true"));
  run.browser.eval(synthetic("o", "metaKey: true, keyCode: 229"));
  await sleep(300);
  run.same("日本語の変換中は動かない", browser.eval(PATH), filtered[0]);
}

async function narrow(run: Run): Promise<void> {
  const { browser } = run;
  browser.viewport(390, 844);
  await run.openHome();
  await sleep(800);
  browser.press("Meta+f");
  await holds(run, "狭い窓の ⌘F は、サイドバーを開いて検索欄にフォーカスする", `${SHEET} && ${SEARCH_FOCUSED}`);
  const listed = await settledList(run);
  browser.screenshot("03-narrow-search");
  browser.press("Meta+s");
  await holds(run, "狭い窓の ⌘S で閉じる", `!(${SHEET})`);
  const newest = (await api<ConversationSummary[]>(run.state, "/api/conversations")).map((conversation) => `/c/${conversation.id}`);
  const index = listed.slice(0, 8).findIndex((path, at) => path !== newest[at]);
  run.check("見えている順は、新しい順と違う所がある", index >= 0, JSON.stringify({ listed, newest }));
  const at = Math.max(index, 0);
  browser.press(`Meta+${at + 1}`);
  await arrive(run, "閉じたままの番号キーは、開いたときに見える順で開く", listed[at]!);
  browser.viewport(1440, 900);
}

async function ack(run: Run): Promise<void> {
  const { browser } = run;
  const items = async (id: string) => (await api<AttentionState>(run.state, "/api/attention")).items.filter((item) => item.conversationId === id && item.kind !== "review").length;
  await run.openHome();
  const first = await run.startConversation("失敗する仕事を頼む");
  await run.settled();
  const second = await run.startConversation("失敗する仕事を頼む");
  await run.settled();

  await holds(run, "対応待ちのある会話には、ボタンが出る", ACK_SHOWN);
  run.check("ボタンのツールチップにキーが出る", browser.eval(ACK_TITLE).endsWith("（⌘D）"), browser.eval(ACK_TITLE));
  browser.press("Meta+n");
  await holds(run, "一覧が開く", PANEL);
  browser.press("Meta+d");
  await sleep(800);
  run.check("対応待ちの一覧を開いている間の ⌘D は何もしない", (await items(second)) > 0);
  browser.press("Escape");
  await holds(run, "一覧が閉じる", `!(${PANEL})`);
  browser.eval(synthetic("d", "metaKey: true, isComposing: true"));
  await sleep(800);
  run.check("変換中の ⌘D は何もしない", (await items(second)) > 0);

  browser.fill(INPUT, "対応中の書きかけ");
  browser.press("Meta+d");
  await holds(run, "入力中の ⌘D で対応済みになる", `!(${ACK_SHOWN})`);
  run.same("サーバーでも対応待ちが消える", await items(second), 0);
  run.check("ほかの会話の対応待ちは残る", (await items(first)) > 0);
  run.same("書きかけの文は消えない", browser.eval(DRAFT), "対応中の書きかけ");
  browser.screenshot("04-acked");
  await stays(run, "ボタンが無い会話の ⌘D は何もしない", "Meta+d");

  await run.openConversation(first);
  await holds(run, "次の会話にボタンが出ている", ACK_SHOWN);
  browser.eval(synthetic("d", "metaKey: true, repeat: true"));
  await sleep(1500);
  run.check("押しっぱなしのくり返しでは、次の会話は対応済みにならない", (await items(first)) > 0 && browser.eval<boolean>(ACK_SHOWN));
  browser.eval(synthetic("d", "metaKey: true"));
  await holds(run, "同じ作り物のイベントでも、押し直せば対応済みになる", `!(${ACK_SHOWN})`);
}

export async function driveShortcuts(run: Run): Promise<void> {
  await order(run);
  await narrow(run);
  await ack(run);
  run.noErrors();
  run.offline();
}
