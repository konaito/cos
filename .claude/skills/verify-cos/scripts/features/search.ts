import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { probe } from "../lib/browser.ts";
import { ROOT } from "../lib/page.ts";
import { sleep } from "../lib/process.ts";
import type { Run } from "../lib/run.ts";

const INPUT = '[data-slot="aui_thread-list-search"] input';
const AI = '[data-slot="aui_thread-list-ai"]';
const STATE = probe<string>(`document.querySelector('${AI}')?.dataset.state ?? ""`);
const PAGE = probe<{ literal: string[]; results: string[]; marked: number }>(`({ literal: [...document.querySelectorAll('[data-conversation-link]')].map((e) => e.dataset.conversationLink), results: [...document.querySelectorAll('[data-ai-result]')].map((e) => e.dataset.aiResult), marked: document.querySelectorAll('${AI} [data-conversation-link], ${AI} [data-slot="aui_thread-list-item"]').length })`);
const pressed = (init: object) => `(document.querySelector('${INPUT}').dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...${JSON.stringify(init)} })), true)`;

export async function driveSearch(run: Run): Promise<void> {
  const { browser, state } = run;
  const log = join(state.runDir, "fake-claude.log");
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => / search /.test(line)).length : 0);
  const conversations = join(state.home, "conversations");
  const records = () => readdirSync(conversations).filter((file) => file.endsWith(".json")).sort();
  const becomes = (expected: string, step: string) => browser.until(step, STATE, (value) => value === expected, 20_000);
  const ask = (text: string) => {
    browser.fill(INPUT, text);
    browser.focus(INPUT);
    browser.press("Enter");
  };

  await run.openHome();
  const id = await run.startConversation("見守りの装置が映らない");
  await run.settled();
  await run.newConversation();
  const before = records();

  browser.fill(INPUT, "あいまい 見守り");
  await sleep(1000);
  run.same("題に無い言い方では、題の一致が0件", browser.eval(PAGE).literal, []);
  run.check("打っただけでは呼ばない", browser.eval(STATE) === "idle" && calls() === 0, `${browser.eval(STATE)} ${calls()}`);
  browser.screenshot("01-literal");

  browser.fill(INPUT, "ゆっくり あいまい 見守り");
  for (const init of [{ keyCode: 229 }, { isComposing: true }, { metaKey: true }, { ctrlKey: true }]) browser.eval(pressed(init));
  await sleep(800);
  run.check("変換の確定と修飾キー付きの Enter では呼ばない", browser.eval(STATE) === "idle" && calls() === 0, `${browser.eval(STATE)} ${calls()}`);

  browser.eval(pressed({}));
  await becomes("loading", "同じ作り方の素の Enter では呼び、待ちの表示が出る");
  browser.screenshot("02-loading");
  await becomes("ok", "結果が足される");
  const found = browser.eval(PAGE);
  run.check("作った会話が候補に出る", found.results.includes(id), JSON.stringify(found));
  run.check("候補の行は、会話の一覧の行の印を持たない", found.marked === 0, String(found.marked));
  run.check("呼び出しは1回", calls() === 1, String(calls()));
  browser.screenshot("03-results");
  browser.click(`[data-ai-result="${id}"]`);
  await browser.until("候補を押すと会話が開く", ROOT, (root) => root?.id === id && root.loaded === "true");
  run.check("候補を押すと会話が開く", true);
  browser.screenshot("04-opened");

  const asked = calls();
  ask("ゆっくり あいまい 見守り 二度目");
  await becomes("loading", "遅い問い合わせを始める");
  for (let waited = 0; calls() === asked && waited < 40; waited++) await sleep(100);
  browser.fill(INPUT, "別の文");
  await becomes("idle", "文を書き換えると、待ちが消える");
  await sleep(5500);
  const stale = browser.eval(PAGE);
  run.check("古い問い合わせの結果は出ない", browser.eval(STATE) === "idle" && stale.results.length === 0, JSON.stringify(stale));
  run.check("書き換えただけでは呼び足さない", calls() === asked + 1, String(calls()));

  ask("当たらない聞き方");
  await becomes("ok", "見つからない");
  run.same("見つからないときは候補が無い", browser.eval(PAGE).results, []);
  ask("上限の聞き方");
  await becomes("usage_limit", "利用上限の表示が出る");
  browser.screenshot("05-limit");
  browser.abortRequests("/api/search");
  ask("届かない聞き方");
  await becomes("unreached", "サーバーに届かないときの表示が出る");
  browser.restoreRequests();
  run.same("検索で会話は増えも減りもしない", records(), before);

  browser.fill(INPUT, "見守り");
  await browser.until("題の一致はそのまま使える", PAGE, (value) => value.literal.includes(id));
  run.check("題の一致はそのまま使える", true);
  run.offline();
}
