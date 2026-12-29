import { CONNECTION, CONVERSATION_LINKS, COUNTS, ROOT } from "../lib/page.ts";
import { Run } from "../lib/run.ts";
import { startServerAgain, stopServer } from "../lib/server.ts";
import { probe } from "../lib/browser.ts";

const PROBLEM = probe<string | null>(`document.querySelector('[data-part="connection-problem"]')?.dataset.problem ?? null`);

export async function driveConnection(run: Run): Promise<void> {
  const { browser, state } = run;
  browser.open("/");
  await browser.until("会話の一覧", CONVERSATION_LINKS, (count) => count > 0);
  run.same("つながっている間は、切断の表示が無い", browser.eval(PROBLEM), null);
  const id = await run.startConversation("切断の前のあいさつ");
  await run.status("done");

  await stopServer(state);
  await browser.until("サーバーを止めると、会話の画面に出る", CONNECTION, (value) => value.notice, 25_000);
  run.check("サーバーを止めると、会話の画面に出る", true);
  browser.screenshot("01-server-down-conversation");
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
