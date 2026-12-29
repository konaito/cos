import type { ModelSettings } from "../../../../../src/shared/protocol.ts";
import { openImages } from "../lib/images.ts";
import { CONNECTION, CONVERSATION_LINKS, COUNTS, LAST_COS_LENGTH, PICKER, ROOT, WATCH_STREAM } from "../lib/page.ts";
import type { State } from "../lib/place.ts";
import { sleep } from "../lib/process.ts";
import { Run } from "../lib/run.ts";
import { api, readLog, startServerAgain, stopServer } from "../lib/server.ts";
import { probe } from "../lib/browser.ts";

const PROBLEM = probe<string | null>(`document.querySelector('[data-part="connection-problem"]')?.dataset.problem ?? null`);

async function setTunnel(state: State, up: boolean): Promise<void> {
  const response = await fetch(`${state.siteUrl}/__fixture/tunnel?up=${up ? 1 : 0}`, { method: "POST" });
  if (!response.ok) throw new Error(`偽のトンネルを切り替えられなかった: ${response.status}`);
}

async function streamThroughSite(run: Run): Promise<string> {
  const { browser } = run;
  browser.open("/");
  await browser.until("会話の一覧", CONVERSATION_LINKS, (count) => count > 0);
  run.same("つながっている間は、切断の表示が無い", browser.eval(PROBLEM), null);
  await run.newConversation();
  browser.eval(WATCH_STREAM);
  await run.send("サイトからのあいさつ");
  const id = await run.createdId();
  await run.status("done");
  const lengths = browser.eval<number[]>("window.__cosLengths");
  run.check("サイトを通しても、文が途中から流れてくる", lengths.length >= 3, `長さの変化 ${lengths.join(",").slice(0, 200)}`);
  browser.screenshot("01-streamed");
  return id;
}

async function pickModel(run: Run, local: State): Promise<void> {
  const { browser } = run;
  // 選ぶ操作は POST なので、中継と Origin の許可がここで通る。
  const sitePicked = async (model: string) => {
    await browser.until("サイトでもモデルの選択が出る", PICKER, (value) => value !== null);
    browser.select('[data-testid="model-select"]', model);
    await sleep(800);
    return (await api<ModelSettings>(local, "/api/models")).choice;
  };
  run.same("サイトを通してモデルを選べる", await sitePicked("opus"), { model: "opus" });
  run.same("サイトを通して既定に戻せる", await sitePicked(""), {});
}

async function cutTunnel(run: Run, local: State): Promise<void> {
  const { browser } = run;
  const slowId = await run.startConversation("ゆっくり書いて");
  await browser.until("流れ始める", LAST_COS_LENGTH, (value) => value.length > 0);
  await setTunnel(local, false);
  await browser.until("途中で切れると会話に表示が出る", CONNECTION, (value) => value.notice, 20_000);
  browser.screenshot("02-cut-while-running");
  const cutLength = browser.eval(LAST_COS_LENGTH).length;
  await setTunnel(local, true);
  const resumed = await browser.until("戻ると続きが出る", LAST_COS_LENGTH, (value) => value.length > cutLength, 20_000);
  run.check("途中で切れて戻ると、続きから出る", true, `${cutLength}字から${resumed.length}字`);
  await browser.until("戻ると会話の表示が消える", CONNECTION, (value) => value.state === "open" && !value.notice, 20_000);
  run.same("つなぎ直しても、送った文は1つのまま", browser.eval(COUNTS).users, 1);
  if (browser.eval(COUNTS).stop) browser.click('[data-testid="stop"]');
  await browser.until("1通が終わる", ROOT, (root) => root !== null && root.status !== "running", 60_000);
  run.check("サーバーの記録も終わっている", readLog(local, slowId).some((event) => event.kind === "run_finished"));
}

async function stopAndRecover(run: Run, local: State, id: string): Promise<void> {
  const { browser } = run;
  await stopServer(local);
  browser.open("/");
  await browser.until("サーバーを止めると、開いたままの画面に出る", PROBLEM, (value) => value === "unreachable", 25_000);
  run.check("サーバーが止まっていても画面は開き、つながらないと出る", browser.eval<boolean>(`document.querySelector('[data-testid="composer-input"]') !== null`));
  browser.screenshot("03-server-down");
  browser.open(`/c/${id}`);
  await browser.until("会話の画面にも出る", CONNECTION, (value) => value.notice, 20_000);
  browser.screenshot("04-server-down-conversation");

  await startServerAgain(local);
  await browser.until("サーバーを戻すと、読み込み直さずに会話が読める", ROOT, (root) => root?.id === id && root.status === "done" && root.loaded === "true", 25_000);
  await browser.until("会話の表示が消える", CONNECTION, (value) => value.state === "open" && !value.notice, 20_000);
  run.check("サーバーを戻すと、読み込み直さずに復帰する", true);
  browser.screenshot("05-recovered");
  await run.send("戻った後のあいさつ");
  await browser.until("2通目が送れる", COUNTS, (value) => value.users === 2);
  await run.status("done");
  run.check("復帰の後に送れる", true);
}

async function showImages(run: Run, local: State): Promise<void> {
  const { browser } = run;
  const shown = await openImages(run, local);
  run.check("サイトを通しても画像が表示される", shown.every((image) => image.width > 0), JSON.stringify(shown));
  browser.screenshot("06-images");
}

export async function driveSite(direct: Run): Promise<void> {
  const local = direct.state;
  const run = new Run({ ...local, url: local.siteUrl }, "site", direct.checks);
  const id = await streamThroughSite(run);
  await pickModel(run, local);
  await cutTunnel(run, local);
  await stopAndRecover(run, local, id);
  await showImages(run, local);
  run.offline();
}
