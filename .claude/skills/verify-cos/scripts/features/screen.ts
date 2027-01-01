import { probe } from "../lib/browser.ts";
import { DRAFT, INPUT, ROOT } from "../lib/page.ts";
import type { Run } from "../lib/run.ts";
import { sleep } from "../lib/process.ts";
import { readLog } from "../lib/server.ts";

// 配られる index.html の asset 名を差し替えて、新しい版の画面が出た状態を作る。読み直すと、差し替えは消える。
const PUBLISH = probe<boolean>(`(() => { const real = window.__realFetch ??= window.fetch.bind(window); window.fetch = async (input, init) => { if (input !== "/") return real(input, init); const html = await (await real("/", init)).text(); return new Response(html.replaceAll('.js"', '.next.js"'), { headers: { "content-type": "text/html" } }); }; window.__samePage = true; return true; })()`);
const LOOK = (state: "hidden" | "visible") => `(() => { Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "${state}" }); document.dispatchEvent(new Event("visibilitychange")); return true; })()`;
const SAME_PAGE = probe<boolean>("window.__samePage === true");
const CHIP = probe<boolean>(`document.querySelector('[data-part="update-status"][data-status="screen"]') !== null`);
const LOSES = probe<string[]>(`[...document.querySelectorAll('[data-part="update-detail"] [data-loses]')].map((e) => e.dataset.loses)`);
const STALL_SEND = probe<boolean>(`(() => { const next = window.fetch.bind(window); window.fetch = (input, init) => String(input).includes("/messages") ? new Promise(() => {}) : next(input, init); return true; })()`);
const PASTE = probe<boolean>(`(() => { const data = new DataTransfer(); const canvas = Object.assign(document.createElement("canvas"), { width: 32, height: 32 }); canvas.getContext("2d").fillRect(0, 0, 32, 32); const bytes = Uint8Array.from(atob(canvas.toDataURL("image/png").split(",")[1]), (c) => c.charCodeAt(0)); data.items.add(new File([bytes], "paste.png", { type: "image/png" })); document.querySelector('[data-testid="composer-input"]').dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })); return true; })()`);
const IMAGES = probe<number>(`document.querySelectorAll('[data-part="composer-images"] img').length`);
type Said = { users: string[]; replies: string[]; queued: number };
const SAID = probe<Said>(`({ users: [...document.querySelectorAll('[data-role="user"] .aui-user-message-content')].map((e) => e.textContent), replies: [...document.querySelectorAll('[data-slot="aui_assistant-message-content"] > .aui-md')].map((e) => e.textContent), queued: document.querySelectorAll("[data-queued-message]").length })`);
const VIEWPORT = '[data-slot="aui_thread-viewport"]';
const SCROLL_TO = (top: "0" | "v.scrollHeight") => `(() => { const v = document.querySelector('${VIEWPORT}'); v.style.scrollBehavior = "auto"; v.scrollTop = ${top}; return true; })()`;
const GAP = probe<number>(`(() => { const v = document.querySelector('${VIEWPORT}'); return Math.round(v.scrollHeight - v.scrollTop - v.clientHeight); })()`);

// 読み直さないことは、調べ終わる時間を置いてから、同じページのままかで見る。
async function stays(run: Run, step: string): Promise<void> {
  await sleep(1500);
  run.check(step, run.browser.eval(SAME_PAGE));
}

async function reloaded(run: Run, step: string): Promise<void> {
  await run.browser.until(step, SAME_PAGE, (same) => !same, 10_000);
  await run.browser.until("読み直した画面の会話が届く", ROOT, (root) => root?.loaded === "true");
  await sleep(500);
  run.check(step, true);
}

async function publish(run: Run, state: "hidden" | "visible"): Promise<void> {
  run.browser.eval(PUBLISH);
  run.browser.eval(LOOK(state));
  await run.browser.until("新しい画面の知らせが出る", CHIP, (shown) => shown, 10_000);
}

function press(run: Run): void {
  run.browser.click('[data-part="update-status"] button');
  run.browser.click('[data-testid="reload-screen"]');
}

async function kept(run: Run): Promise<void> {
  const { browser } = run;
  await run.openHome();
  const id = await run.startConversation("画面の更新の確かめ");
  await run.status("done");
  browser.eval(LOOK("hidden"));
  await sleep(1500);
  run.check("新しい版が無ければ、隠れていても知らせを出さない", !browser.eval(CHIP));

  await publish(run, "visible");
  await stays(run, "見ている間は、自動では読み直さない");
  browser.screenshot("01-offer");

  browser.fill(INPUT, "書きかけの文");
  browser.eval(LOOK("hidden"));
  await stays(run, "書きかけの文があれば、隠れていても読み直さない");
  browser.eval(PASTE);
  await browser.until("画像が添わる", IMAGES, (count) => count === 1);
  browser.eval(LOOK("visible"));
  press(run);
  run.same("画像を添えていると、失う物を出す", browser.eval(LOSES), ["attachments"]);
  await stays(run, "失う物を出した段では読み直さない");
  browser.screenshot("02-loses");
  browser.click('[data-testid="remove-image"]');
  browser.press("Escape");
  press(run);
  await reloaded(run, "文だけなら、押すとすぐ読み直す");
  run.same("書きかけの文が残る", browser.eval(DRAFT), "書きかけの文");
  run.clearInput();

  await publish(run, "visible");
  browser.eval(PASTE);
  await browser.until("画像が添わる", IMAGES, (count) => count === 1);
  browser.eval(LOOK("hidden"));
  await stays(run, "画像だけを添えていても、隠れていて読み直さない");
  browser.click('[data-testid="remove-image"]');
  browser.eval(STALL_SEND);
  await run.sendWithEnter("届いていない文");
  await sleep(500);
  browser.eval(LOOK("hidden"));
  await stays(run, "送り終わっていない文があれば、隠れていても読み直さない");
  browser.eval(LOOK("visible"));
  press(run);
  run.same("送り終わっていない文を、失う物に出す", browser.eval(LOSES), ["unsent"]);
  run.same("記録には届いていない", readLog(run.state, id).filter((event) => event.kind === "user").length, 1);
}

async function during(run: Run): Promise<void> {
  const { browser } = run;
  await run.openHome();
  const id = await run.startConversation("ゆっくり書いて");
  await run.status("running");
  await run.sendWithEnter("待ちに残る文");
  await browser.until("待ちの列に出る", SAID, (said) => said.queued === 1);
  await publish(run, "hidden");
  await stays(run, "返事の途中は、隠れていても読み直さない");
  browser.eval(LOOK("visible"));
  press(run);
  await reloaded(run, "返事の途中でも、押せば読み直す");
  run.check("読み直した時点でも、返事は途中", browser.eval(ROOT)?.status === "running");
  run.same("待ちの文が残る", browser.eval(SAID).queued, 1);
  browser.screenshot("03-mid-reply");
  await browser.until("2通とも返事が終わる", SAID, (said) => said.users.length === 2 && said.queued === 0, 60_000);
  await run.settled();
  const after = browser.eval(SAID);
  run.same("送った文は、1通ずつ", after.users, ["ゆっくり書いて", "待ちに残る文"]);
  await run.openConversation(id);
  run.same("返事は、開き直した物と同じで、欠けも重複も無い", after, browser.eval(SAID));
}

async function automatic(run: Run): Promise<void> {
  const { browser } = run;
  await run.openHome();
  await run.startConversation("長文で返して");
  await run.status("done", 90_000);
  browser.eval(SCROLL_TO("0"));
  await publish(run, "hidden");
  await stays(run, "末尾より上を読んでいれば、隠れていても読み直さない");
  run.check("読んでいる位置が動かない", browser.eval(GAP) > 100);
  const before = browser.eval(SAID);
  browser.eval(SCROLL_TO("v.scrollHeight"));
  browser.eval(LOOK("hidden"));
  await reloaded(run, "末尾を読み終え、隠れていて、失う物が無ければ読み直す");
  run.same("読み直しても、発言が同じ", browser.eval(SAID), before);

  // 読み直しても古い画面のままの場合（キャッシュなど）。
  await publish(run, "hidden");
  await stays(run, "同じ版へは、自動の読み直しを繰り返さない");
  run.check("知らせとボタンは残る", browser.eval(CHIP));
  browser.screenshot("04-no-loop");
}

export async function driveScreen(run: Run): Promise<void> {
  await kept(run);
  await during(run);
  await automatic(run);
  run.noErrors();
  run.offline();
}
