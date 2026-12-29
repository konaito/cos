import { CONNECTION, CONVERSATION_LINKS, COUNTS, ROOT } from "../lib/page.ts";
import { Run } from "../lib/run.ts";
import { startServerAgain, stopServer } from "../lib/server.ts";
import { probe } from "../lib/browser.ts";

const PROBLEM = probe<string | null>(`document.querySelector('[data-part="connection-problem"]')?.dataset.problem ?? null`);
// 切断の知らせの数と出る場所。会話の中の帯は無いので、alert は見出しの横の1つだけになる。
const SHOWN = probe<Shown>(`({ places: [...document.querySelectorAll('[data-part="connection-problem"]')].map((e) => e.closest('[data-part="update-status"]')?.dataset.place ?? "other"), alerts: document.querySelectorAll('[data-conversation-id] [role="alert"]').length })`);
type Shown = { places: string[]; alerts: number };
const COMPOSER_TOP = probe<number>(`Math.round(document.querySelector('[data-testid="composer-input"]').getBoundingClientRect().top)`);
const DETAIL = probe<boolean>(`document.querySelector('[data-part="update-detail"] [data-item="unreachable"]') !== null`);
const TRIGGER = '[data-part="update-status"] button';

export async function driveConnection(run: Run): Promise<void> {
  const { browser, state } = run;
  browser.open("/");
  await browser.until("会話の一覧", CONVERSATION_LINKS, (count) => count > 0);
  run.same("つながっている間は、切断の表示が無い", browser.eval(PROBLEM), null);
  const id = await run.startConversation("切断の前のあいさつ");
  await run.status("done");
  const composerTop = browser.eval(COMPOSER_TOP);

  await stopServer(state);
  await browser.until("サーバーを止めると、会話の画面に出る", CONNECTION, (value) => value.notice, 25_000);
  run.check("サーバーを止めると、会話の画面に出る", true);
  run.same("切断は CoS の横の1か所にだけ出て、会話の中に帯が無い", browser.eval(SHOWN), { places: ["sidebar"], alerts: 0 });
  run.same("切断の表示で、入力欄の位置は変わらない", browser.eval(COMPOSER_TOP), composerTop);
  browser.screenshot("01-server-down-conversation");
  browser.click(TRIGGER);
  await browser.until("押すと中身が開く", DETAIL, (open) => open);
  run.check("押すと中身が開く", true);
  browser.screenshot("01-server-down-conversation-detail");
  browser.click(TRIGGER);
  browser.viewport(390, 844, 2);
  await browser.until("狭い幅では header に出る", SHOWN, (value) => value.places.join() === "header", 25_000);
  run.same("狭い幅でも、切断は1か所にだけ出て、会話の中に帯が無い", browser.eval(SHOWN), { places: ["header"], alerts: 0 });
  browser.screenshot("01-server-down-conversation-narrow");
  browser.viewport(1440, 900);
  await browser.until("広い幅に戻すと CoS の横に出る", SHOWN, (value) => value.places.join() === "sidebar");
  browser.click('[data-testid="new-conversation"]');
  await browser.until("会話の外にも出る", PROBLEM, (value) => value === "unreachable", 25_000);
  run.check("会話の外では、つながらないと出る", true);
  browser.screenshot("02-server-down");
  browser.click(`[data-conversation-link][href="/c/${id}"]`);

  await startServerAgain(state);
  await browser.until("サーバーを戻すと、読み込み直さずに会話が読める", ROOT, (root) => root?.id === id && root.status === "done" && root.loaded === "true", 25_000);
  await browser.until("会話の表示が消える", CONNECTION, (value) => value.state === "open" && !value.notice, 20_000);
  run.check("サーバーを戻すと、読み込み直さずに復帰する", true);
  browser.screenshot("03-recovered");
  await run.send("戻った後のあいさつ");
  await browser.until("2通目が送れる", COUNTS, (value) => value.users === 2);
  await run.status("done");
  run.check("復帰の後に送れる", true);
  run.offline();
}
