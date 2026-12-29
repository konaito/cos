import { statSync } from "node:fs";
import { join } from "node:path";
import { HEAVY_END, heavyConversation, INPUT_END, OUTPUT_END, OWN_TOOL } from "../heavy.ts";
import { sleep } from "../lib/process.ts";
import { Run } from "../lib/run.ts";
import { writeSeed } from "../seed.ts";
import { spawnSlowRoute } from "../slow-route.ts";

const LINK = (id: string) => `document.querySelector('[data-conversation-link="${id}"]')`;
const TOOL = `[data-tool-id="${OWN_TOOL}"]`;
const TOOL_STATE = `(() => { const tool = document.querySelector('${TOOL}'); return { detail: tool.dataset.toolDetail ?? null, input: tool.textContent.includes("${INPUT_END}"), output: tool.textContent.includes("${OUTPUT_END}"), failed: tool.querySelector('[data-part="tool-detail-failed"]') !== null }; })()`;
type ToolLook = { detail: string | null; input: boolean; output: boolean; failed: boolean };
const HEAVY_OPEN_MS = 2500;
const openAndWatch = (id: string) => `(() => {
  const watch = (window.__open = { ms: null, skeleton: false, welcome: false, partial: false });
  const from = performance.now();
  ${LINK(id)}.click();
  const look = () => {
    const root = document.querySelector('[data-conversation-id="${id}"]');
    if (document.querySelector('[data-slot="aui_thread-history-skeleton"]')) watch.skeleton = true;
    if (root?.querySelector(".aui-thread-welcome-root")) watch.welcome = true;
    if (root?.querySelector("[data-role]") && !root.textContent.includes("${HEAVY_END}")) watch.partial = true;
    if (root?.textContent.includes("${HEAVY_END}")) watch.ms = Math.round(performance.now() - from);
    else setTimeout(look, 10);
  };
  look();
  return true;
})()`;

export async function driveOpen(direct: Run): Promise<void> {
  const [heavy, stalled, split] = ["c-heavy-first", "c-heavy-stalled", "c-heavy-split"] as const;
  writeSeed(direct.state.home, heavyConversation(heavy, "道具の出力が長い会話"));
  writeSeed(direct.state.home, heavyConversation(stalled, "返事が来ない会話"));
  writeSeed(direct.state.home, heavyConversation(split, "分かれて届く会話", 60));
  const route = await spawnSlowRoute({ target: direct.state.url, web: process.env.COS_VERIFY_WEB, kbps: 2000, delayMs: 60 });
  const run = new Run({ ...direct.state, url: route.url }, "open", direct.checks);
  const { browser } = run;
  const opened = () => browser.until<{ ms: number | null; skeleton: boolean; welcome: boolean; partial: boolean }>("会話の終わりの文が出る", "window.__open", (value) => value.ms !== null, 20_000);
  // 返事を遅らせた要求があると agent-browser の open は戻らないので、ページの中から移る。
  const go = (path: string) => browser.eval<boolean>(`(setTimeout(() => location.assign("${path}"), 0), true)`);
  const links = `document.querySelectorAll("[data-conversation-link]").length`;
  const ready = `(() => { const root = document.querySelector("[data-conversation-id]"); return root?.dataset.loaded === "true" && root.dataset.connection === "open"; })()`;
  try {
    browser.open("/favicon.svg");
    await route.hold(/^\/api\/conversations$/, 5000);
    go("/");
    const listed = await browser.until<number>("一覧の返事が読み直しの間隔より遅くても、一覧が出る", links, (count) => count > 0, 12_000).catch(() => 0);
    run.check("一覧の返事が読み直しの間隔（4秒）より遅くても、一覧が出る", listed > 0, `${listed}本`);
    await route.reset();
    await browser.until<number>("一覧", links, (count) => count > 0);

    browser.eval<boolean>(openAndWatch(heavy));
    const first = await opened();
    await sleep(300);
    const full = statSync(join(direct.state.home, "conversations", `${heavy}.jsonl`)).size;
    const bytes = await route.received(/\/events/);
    run.check("受け取る量が、記録の3割より少ない", bytes < full * 0.3, `${bytes} / ${full} byte`);
    run.check(`細い回線でも、長い会話が${HEAVY_OPEN_MS}msまでに出る`, first.ms! < HEAVY_OPEN_MS, `${first.ms}ms`);
    const GAP = `(() => { const view = document.querySelector('[data-slot="aui_thread-viewport"]'); return Math.round(view.scrollHeight - view.clientHeight - view.scrollTop); })()`;
    const gap = browser.eval<number>(GAP);
    run.check("開くと末尾が見える", gap <= 2, `末尾まで${gap}px`);
    browser.screenshot("01-heavy");

    await route.fail(/\/tools\//);
    browser.click(`${TOOL} button`);
    const failed = await browser.until<ToolLook>("全文を読めなかったと出る", TOOL_STATE, (value) => value.failed, 5000).catch(() => undefined);
    run.check("道具の全文を読めなかったら、そう出る", failed?.failed === true && !failed.output);
    browser.screenshot("02-detail-failed");
    await route.fail(undefined);
    if (failed) browser.click('[data-testid="retry-tool-detail"]');
    await browser.until<ToolLook>("全文が出る", TOOL_STATE, (value) => value.input && value.output && !value.failed);
    run.check("道具を開くと、入力も出力も全文が読める", true);
    browser.screenshot("03-detail");

    browser.eval<boolean>(`(${LINK("c-seed-plain")}.click(), true)`);
    await browser.until<boolean>("別の会話", `document.querySelector('[data-conversation-id="c-seed-plain"]') !== null && ${ready}`, (ok) => ok);
    await sleep(300);
    await route.reset();
    browser.eval<boolean>(openAndWatch(heavy));
    const back = await opened();
    await browser.until<boolean>("戻った会話がつながる", ready, (ok) => ok);
    await sleep(300);
    run.check("一度開いた会話に戻ると、骨組みを挟まない", !back.skeleton && back.ms! < 200, `${back.ms}ms、骨組み ${back.skeleton}`);
    const more = await route.received(/\/events/);
    run.check("戻ったときは、続きだけを受け取る", more < 2000, `${more} byte`);
    browser.screenshot("04-back");

    await route.reset();
    await route.pause(/\/events/, 40_000, 1500);
    browser.eval<boolean>(openAndWatch(split));
    const parts = await opened();
    await sleep(500);
    run.check("分かれて届いても、新しい会話の画面も途中の中身も出さない", !parts.welcome && !parts.partial && parts.ms! >= 1500, JSON.stringify(parts));
    const tail = browser.eval<{ gap: number; height: number }>(`({ gap: ${GAP}, height: document.querySelector('[data-slot="aui_thread-viewport"]').scrollHeight })`);
    run.check("分かれて届いても、画面より長い会話の末尾が見える", tail.gap <= 2 && tail.height > 3000, JSON.stringify(tail));
    browser.eval<boolean>(`(${LINK(heavy)}.click(), true)`);
    await browser.until<boolean>("別の会話", `document.querySelector('[data-conversation-id="${heavy}"]') !== null && ${ready}`, (ok) => ok);
    browser.eval<boolean>(openAndWatch(split));
    await opened();
    await sleep(500);
    const again = browser.eval<number>(GAP);
    run.check("画面より長い会話に戻っても、末尾が見える", again <= 2, `末尾まで${again}px`);

    await route.reset();
    await route.stall(/\/events/, 1);
    browser.eval<boolean>(openAndWatch(stalled));
    const noted = await browser.until<boolean>("待っている物が出る", `document.querySelector('[data-part="waiting"]') !== null`, (ok) => ok, 6000).catch(() => false);
    run.check("返事が来ない間、何を待っているかが出る", noted);
    browser.screenshot("05-waiting");
    const recovered = await opened().catch(() => undefined);
    run.check("返事の来ない接続を捨ててつなぎ直し、中身が出る", recovered !== undefined, `${recovered?.ms}ms`);
    run.check("中身が出たら、待っている表示は消える", browser.eval<boolean>(`document.querySelector('[data-part="waiting"]') === null`));

    await route.reset();
    await route.hold(/^\/api\/conversations$/, 6000);
    go(`/c/${heavy}`);
    const kept = await browser.until<number>("前回の一覧", links, (count) => count > 0, 3000).catch(() => 0);
    const title = browser.eval<string | null>(`document.querySelector('[data-part="page-title"]')?.textContent ?? null`);
    run.check("読み込み直すと、返事を待たずに前回の一覧と題が出る", kept > 0 && title === "道具の出力が長い会話", `${kept}本、題「${title}」`);
    browser.screenshot("06-remembered-list");
  } finally {
    route.stop();
  }
}
