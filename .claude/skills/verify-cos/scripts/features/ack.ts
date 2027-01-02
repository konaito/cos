import type { AttentionState } from "../../../../../src/shared/attention.ts";
import { probe } from "../lib/browser.ts";
import { ATTENTION, type Fit } from "../lib/page.ts";
import { sleep } from "../lib/process.ts";
import type { Run } from "../lib/run.ts";
import { api } from "../lib/server.ts";
import { leaveUnshippedWork, Panel } from "./attention.ts";
import { finishedElsewhere } from "./read.ts";

const BUTTON = '[data-testid="attention-ack-here"]';
const SHOWN = `document.querySelector('${BUTTON}') !== null`;
const PLACE = probe<Fit & { left: boolean; titled: boolean }>(`(() => {
  const button = document.querySelector('${BUTTON}');
  const header = button.closest("header");
  const inside = [...header.querySelectorAll("button")].every((e) => { const box = e.getBoundingClientRect(); return box.left >= 0 && box.right <= innerWidth; });
  return { inside, overflow: header.scrollWidth - header.clientWidth, left: button.nextElementSibling?.dataset.testid === "attention-button", titled: button.title !== "" && button.getAttribute("aria-label") === button.title };
})()`);

const itemsOf = async (run: Run) => (await api<AttentionState>(run.state, "/api/attention")).items;

const ROW = (id: string) => `[data-thread-row="${id}"]`;
const ROW_STATE = (id: string) =>
  probe<{ group: string | null; state: string | null; mark: boolean; ready: boolean; error: boolean; path: string }>(`(() => {
  const row = document.querySelector('${ROW(id)}');
  let head = row;
  while (head && !head.dataset.threadGroup) head = head.previousElementSibling;
  const shown = (selector) => { const e = row?.querySelector(selector); return !!e && getComputedStyle(e).display !== "none"; };
  return { group: head?.dataset.threadGroup ?? null, state: row?.querySelector('[data-part="thread-ack"]')?.dataset.ackState ?? null, mark: shown('[data-attention-mark]'), ready: shown('[data-ack-check="ready"]'), error: row?.querySelector('[data-part="thread-ack-error"]') !== null, path: location.pathname };
})()`);
// 緑の点滅と見出しの移動は短いので、ページの中で順に控える。
const WATCH = (id: string) => `(() => {
  window.__ack = [];
  const read = () => {
    const row = document.querySelector('${ROW(id)}');
    let head = row;
    while (head && !head.dataset.threadGroup) head = head.previousElementSibling;
    const check = row?.querySelector('[data-ack-check="done"]');
    const now = [row?.querySelector('[data-part="thread-ack"]')?.dataset.ackState ?? "none", head?.dataset.threadGroup ?? "none", check ? getComputedStyle(check).animationName : "none"].join(" ");
    if (window.__ack.at(-1) !== now) window.__ack.push(now);
  };
  read();
  new MutationObserver(read).observe(document.body, { subtree: true, childList: true, attributes: true });
  return true;
})()`;

async function ackFromList(run: Run): Promise<void> {
  const { browser } = run;
  const mine = async (id: string) => (await itemsOf(run)).filter((item) => item.conversationId === id).map((item) => item.kind);

  for (const [width, height, name, motion] of [[1440, 900, "wide", "ack-blink"], [390, 700, "narrow", "none"]] as const) {
    browser.viewport(1440, 900);
    await run.openHome();
    const id = await run.startConversation("失敗する仕事を頼む");
    await run.settled();
    await run.newConversation();
    browser.viewport(width, height, 2);
    browser.reducedMotion(motion === "none");
    await sleep(500);
    if (name === "narrow") browser.click('[aria-label="サイドバーの開閉"]');
    await browser.until("印のある行は要確認にある", ROW_STATE(id), (value) => value.group === "attention" && value.mark);
    const path = browser.eval(ROW_STATE(id)).path;
    if (name === "wide") {
      browser.hover(`${ROW(id)} [data-part="thread-ack"]`);
      const hovered = browser.eval(ROW_STATE(id));
      run.check("印にホバーすると、灰色のチェックに変わる", hovered.ready && !hovered.mark, JSON.stringify(hovered));
      browser.screenshot(`04-${name}-hover`);
      browser.abortRequests("/api/attention/ack");
      browser.click(`${ROW(id)} [data-part="thread-ack"]`);
      const failed = await browser.until("保存できないと、行に失敗を出す", ROW_STATE(id), (value) => value.error);
      run.check("保存できないと、印を残して要確認のままにする", failed.state === "mark" && failed.group === "attention", JSON.stringify(failed));
      browser.screenshot(`04-${name}-failed`);
      browser.restoreRequests();
    } else {
      browser.screenshot(`04-${name}-before`);
    }
    browser.eval(WATCH(id));
    browser.click(`${ROW(id)} [data-part="thread-ack"]`);
    await browser.until("緑のチェックが出る", ROW_STATE(id), (value) => value.state === "done");
    browser.screenshot(`04-${name}-done`);
    const moved = await browser.until("日付の見出しへ移る", ROW_STATE(id), (value) => value.group === "today" && value.state === null);
    const seen = browser.eval<string[]>("window.__ack");
    const green = seen.indexOf(`done attention ${motion}`);
    run.check(`幅${width}pxで、緑のチェックは要確認にいる間に出て、その後に日付の側へ移る`, green >= 0 && seen.findIndex((one) => one.includes(" today ")) > green, JSON.stringify(seen));
    run.same("押しても会話は切り替わらない", moved.path, path);
    run.same("サーバーでもその会話の対応待ちが消える", await mine(id), []);
    browser.screenshot(`04-${name}-moved`);
    browser.open("/");
    if (name === "narrow") browser.click('[aria-label="サイドバーの開閉"]');
    await browser.until("読み込み直しても、日付の側のまま", ROW_STATE(id), (value) => value.group === "today" && value.state === null);
    run.check("読み込み直しても戻らない", (await mine(id)).length === 0);
  }
  browser.reducedMotion(false);
  browser.viewport(1440, 900);
}

const unreadElsewhere = async (run: Run) => {
  const id = await run.startConversation("ゆっくり書いて");
  await run.newConversation();
  await finishedElsewhere(run, id);
  await run.browser.until("未読の会話は要確認にある", ROW_STATE(id), (value) => value.group === "attention" && value.mark);
  return id;
};

// 未読は、会話を開いて読んでも、行の印を押しても、読み込み直さずに日付の見出しへ移る。
async function leaveList(run: Run): Promise<void> {
  const { browser } = run;
  await run.openHome();
  const opened = await unreadElsewhere(run);
  const pressed = await unreadElsewhere(run);
  browser.screenshot("05-unread");

  browser.click(`${ROW(pressed)} [data-part="thread-ack"]`);
  await browser.until("未読の印を押すと日付の側へ移る", ROW_STATE(pressed), (value) => value.group === "today");
  run.same("未読の印を押すと、読まずに対応済みになる", (await itemsOf(run)).filter((item) => item.conversationId === pressed), []);

  browser.eval("(window.__kept = true)");
  browser.click(`[data-conversation-link="${opened}"]`);
  const read = await browser.until("開いて読むと日付の側へ移る", ROW_STATE(opened), (value) => value.group === "today" && value.state === null);
  run.check("未読の会話を開いて末尾を見ると、読み込み直さずに日付の側へ移る", read.path === `/c/${opened}` && browser.eval<boolean>("window.__kept === true"), JSON.stringify(read));
  browser.screenshot("05-read-moved");
}

// 見出しの「対応済みにする」。開いている会話の、未読でない対応待ちだけをまとめて消す。
export async function driveAck(run: Run): Promise<void> {
  const { browser } = run;
  const { projects } = leaveUnshippedWork(run.state.home);
  await run.openHome();
  run.check("会話を開いていない画面には、ボタンが無い", !browser.eval<boolean>(SHOWN));

  const other = await run.startConversation("失敗する仕事を頼む");
  await run.settled();
  await run.newConversation();
  await run.send(`出荷して ${projects}`);
  const id = await run.createdId();
  await run.newConversation();
  await finishedElsewhere(run, id);

  browser.open(`/c/${id}`);
  const panel = new Panel(run, id);
  await panel.open();
  const work = (kind: string) => kind !== "review";
  await panel.entries("PR になっていない変更と PR が残る", (list) => list.filter((entry) => work(entry.kind)).length === 2 && list.every((entry) => entry.check !== "pending"), 30_000);
  await panel.close();
  // 件数を比べる前に、開いた会話の未読が消えるのを待つ。
  await browser.until<boolean>("未読が消える", `document.querySelector('[data-thread-row="${id}"] [data-attention-mark]')?.getAttribute("aria-label")?.includes("未読") !== true`, (value) => value);
  await browser.until<boolean>("対応待ちのある会話には、ボタンが出る", SHOWN, (value) => value);

  for (const [width, height, name] of [[390, 700, "narrow"], [900, 800, "middle"], [1440, 900, "wide"]] as const) {
    browser.viewport(width, height, 2);
    await sleep(500);
    const place = browser.eval(PLACE);
    run.check(`幅${width}pxで、対応待ちのすぐ左に出て、見出しが崩れない`, place.inside && place.overflow <= 0 && place.left && place.titled, JSON.stringify(place));
    browser.screenshot(`01-${name}-button`);
  }

  const before = await itemsOf(run);
  const rest = before.filter((item) => item.conversationId !== id).map((item) => item.key);
  const count = browser.eval(ATTENTION)!.count!;
  browser.click(BUTTON);
  await browser.until<boolean>("押すと、ボタンが消える", SHOWN, (value) => !value);
  await browser.until("見出しの件数が減る", ATTENTION, (value) => value?.count === count - 2);
  const after = (await itemsOf(run)).map((item) => item.key);
  run.same("ほかの会話の対応待ちは変わらない", after, rest);
  run.check("ほかの会話の失敗は残る", after.includes(`failed:${other}`));
  run.check("会話の一覧の印が消える", !browser.eval<boolean>(`document.querySelector('[data-thread-row="${id}"] [data-attention-mark]') !== null`));
  browser.screenshot("02-acked");

  browser.open(`/c/${id}`);
  await browser.until("読み込み直しても戻らない", ATTENTION, (value) => value?.count === count - 2);
  run.check("読み込み直しても、ボタンは出ない", !browser.eval<boolean>(SHOWN));

  browser.open(`/c/${other}`);
  await browser.until<boolean>("失敗の残る会話には、ボタンが出る", SHOWN, (value) => value);
  browser.abortRequests("/api/attention/ack");
  browser.click(BUTTON);
  await browser.until<boolean>("保存できないと、失敗を出して残す", `document.querySelector('[data-part="attention-ack-here-error"]') !== null && ${SHOWN}`, (value) => value);
  run.check("保存できないと、失敗を出して残す", true);
  browser.screenshot("03-failed");
  browser.restoreRequests();
  browser.click(BUTTON);
  await browser.until<boolean>("もう一度押すと消える", SHOWN, (value) => !value);
  run.check("もう一度押すと消える", (await itemsOf(run)).every((item) => item.key !== `failed:${other}`));
  await ackFromList(run);
  await leaveList(run);
  run.noErrors();
  run.offline();
}
