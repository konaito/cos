import { retryPath, type LogEvent } from "../../../../../src/shared/protocol.ts";
import { probe } from "../lib/browser.ts";
import { INPUT } from "../lib/page.ts";
import { sleep } from "../lib/process.ts";
import type { Run } from "../lib/run.ts";
import { readLog } from "../lib/server.ts";

const BUTTON = '[data-testid="retry-run"]';
type Shown = { users: number; images: number; notices: number; buttons: number; onLast: boolean; activity: string; overflow: number; inside: boolean };
const SHOWN = probe<Shown>(`(() => {
  const notices = [...document.querySelectorAll('[data-part="run-notice"]')];
  const button = document.querySelector('${BUTTON}');
  const box = button?.getBoundingClientRect();
  return {
    users: document.querySelectorAll('[data-role="user"]').length,
    images: document.querySelectorAll('[data-role="user"] [data-part="user-images"] img').length,
    notices: notices.length,
    buttons: document.querySelectorAll('${BUTTON}').length,
    onLast: notices.at(-1)?.querySelector('${BUTTON}') != null,
    activity: document.querySelector('[data-part="run-activity"]')?.textContent ?? "",
    overflow: document.documentElement.scrollWidth - innerWidth,
    inside: box !== undefined && box.left >= 0 && box.right <= innerWidth && box.height > 0,
  };
})()`);
const PASTE_IMAGE = `(() => { const canvas = Object.assign(document.createElement("canvas"), { width: 120, height: 80 }); const context = canvas.getContext("2d"); context.fillStyle = "#36c"; context.fillRect(0, 0, 120, 80); const bytes = Uint8Array.from(atob(canvas.toDataURL("image/png").split(",")[1]), (c) => c.charCodeAt(0)); const data = new DataTransfer(); data.items.add(new File([bytes], "paste.png", { type: "image/png" })); document.querySelector('[data-testid="composer-input"]').dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })); return true; })()`;

const retries = (log: LogEvent[]) => log.filter((event) => event.kind === "notices" && event.retry).length;

async function retryOnce(run: Run): Promise<void> {
  const { browser } = run;
  await run.openHome();
  await run.newConversation();
  browser.eval<boolean>(PASTE_IMAGE);
  await browser.untilTrue("画像が添わる", `document.querySelectorAll('[data-part="composer-images"] img').length === 1`);
  browser.fill(INPUT, "接続が切れる");
  browser.click('[data-testid="composer-send"]');
  const id = await run.createdId();
  await run.status("error");
  const failed = await browser.until("やり直しのボタンが出る", SHOWN, (value) => value.buttons === 1);
  run.check("エラーの枠にだけボタンが出る", failed.onLast && failed.notices === 1, JSON.stringify(failed));
  browser.screenshot("01-error");

  await run.openConversation(id);
  run.same("読み込み直した後も出る", (await browser.until("ボタン", SHOWN, (value) => value.buttons === 1)).onLast, true);
  browser.viewport(390, 844);
  await sleep(500);
  const narrow = browser.eval(SHOWN);
  run.check("390pxの幅で、ボタンが画面に収まり、横にはみ出さない", narrow.inside && narrow.overflow <= 0, JSON.stringify(narrow));
  browser.screenshot("02-error-narrow");
  browser.viewport(1440, 900);

  const { seq } = readLog(run.state, id).findLast((event) => event.kind === "run_finished")!;
  browser.focus(BUTTON);
  browser.press("Enter");
  browser.press("Enter");
  const during = await browser.until("やり直し中の表示", SHOWN, (value) => value.activity !== "");
  run.check("やり直している間は、そのことが出て、ボタンは消える", during.activity.includes("もう一度試しています") && during.buttons === 0, JSON.stringify(during));
  browser.screenshot("03-retrying");
  await run.status("done");
  const done = browser.eval(SHOWN);
  run.same("持ち主の発言と画像は1つのまま、前の枠は残り、ボタンは無い", { users: done.users, images: done.images, notices: done.notices, buttons: done.buttons }, { users: 1, images: 1, notices: 1, buttons: 0 });
  run.same("やり直しは1回だけ記録に残る", retries(readLog(run.state, id)), 1);
  const again = await fetch(`${run.state.url}${retryPath(id)}`, { method: "POST", headers: { "content-type": "application/json", origin: run.state.url }, body: JSON.stringify({ seq }) });
  run.same("同じ返事をもう一度頼むと断られる", again.status, 409);
  browser.screenshot("04-done");
}

async function failAgain(run: Run): Promise<void> {
  const { browser } = run;
  const id = await run.startConversation("ずっと切れる");
  await run.status("error");
  await browser.until("ボタン", SHOWN, (value) => value.buttons === 1);
  browser.click(BUTTON);
  const failed = await browser.until("また失敗する", SHOWN, (value) => value.notices === 2 && value.buttons === 1, 30_000);
  run.check("また失敗すると、後の枠にだけボタンが出る", failed.onLast && failed.users === 1, JSON.stringify(failed));
  run.same("やり直しは1回", retries(readLog(run.state, id)), 1);
  browser.screenshot("05-failed-again");
}

async function elsewhere(run: Run): Promise<void> {
  const { browser } = run;
  await run.openConversation("c-seed-timeout");
  run.same("時間切れの枠には出ない", browser.eval(SHOWN).buttons, 0);
  await run.openConversation("c-seed-error");
  run.same("前からある記録のエラーの枠にも出る", (await browser.until("ボタン", SHOWN, (value) => value.buttons === 1)).onLast, true);
}

export async function driveRetry(run: Run): Promise<void> {
  await retryOnce(run);
  await failAgain(run);
  await elsewhere(run);
  run.noErrors();
  run.offline();
}
