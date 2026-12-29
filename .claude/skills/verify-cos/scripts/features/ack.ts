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
  await browser.until<boolean>("未読が消える", `document.querySelector('[data-conversation-link="${id}"] [data-attention-mark]')?.getAttribute("aria-label")?.includes("未読") !== true`, (value) => value);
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
  run.check("会話の一覧の印が消える", !browser.eval<boolean>(`document.querySelector('[data-conversation-link="${id}"] [data-attention-mark]') !== null`));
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
  run.noErrors();
  run.offline();
}
