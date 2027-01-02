import type { AttentionState } from "../../../../../src/shared/attention.ts";
import type { ConversationSummary } from "../../../../../src/shared/protocol.ts";
import { ATTENTION, ROOT, TOGGLE_BAR } from "../lib/page.ts";
import type { State } from "../lib/place.ts";
import { sleep } from "../lib/process.ts";
import type { Run } from "../lib/run.ts";
import { api, restartServer } from "../lib/server.ts";

const unreadIn = async (state: State, id: string) =>
  (await api<AttentionState>(state, "/api/attention")).items.some((item) => item.kind === "review" && item.conversationId === id);

// 画面を開かずに、bot と CoS の返事が終わって未読になるのを待つ。
export async function finishedElsewhere(run: Run, id: string): Promise<void> {
  const deadline = Date.now() + 90_000;
  while ((await api<ConversationSummary>(run.state, `/api/conversations/${id}`)).running || !(await unreadIn(run.state, id))) {
    if (Date.now() > deadline) throw new Error(`会話 ${id} が未読にならない`);
    await sleep(250);
  }
}

// 裏のタブは、ページの中で visibilityState を差し替えて作る。ページを読み込み直すと戻る。
const HIDE_TAB = `(Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" }), true)`;
const SHOW_TAB = `(delete document.visibilityState, document.visibilityState === "visible")`;
const END_GAP = `(() => { const view = document.querySelector('[data-slot="aui_thread-viewport"]'); return view ? { overflow: view.scrollHeight - view.clientHeight, gap: view.scrollHeight - view.clientHeight - view.scrollTop } : { overflow: 0, gap: 0 }; })()`;
type EndGap = { overflow: number; gap: number };
// 画面が既読にするまでの時間（0.5秒を2回）より十分に長く待つ。
const UNREAD_HOLD_MS = 2500;

export async function driveRead(run: Run, id: string): Promise<void> {
  const { browser, state } = run;
  const link = (target: string) => `[data-conversation-link="${target}"]`;
  const rowUnread = (target: string) => `document.querySelector('[data-thread-row="${target}"] [data-attention-mark]')?.getAttribute("aria-label")?.includes("未読") === true`;
  const reviews = `Number(document.querySelector('[data-attention-count="review"]')?.textContent ?? 0)`;
  const stays = async (step: string, target: string) => {
    await sleep(UNREAD_HOLD_MS);
    run.check(step, (await unreadIn(state, target)) && browser.eval<boolean>(rowUnread(target)));
  };
  const goes = async (step: string, target: string) => {
    await browser.until<boolean>(step, rowUnread(target), (value) => !value);
    run.check(step, !(await unreadIn(state, target)));
  };
  const panel = (shown: boolean) => browser.until<boolean>("一覧の開閉", `document.querySelector('[data-part="attention-panel"]') !== null`, (value) => value === shown);

  // 裏のタブで開いても読んでいない。表に出して末尾が見えると読む。
  browser.open("/");
  await browser.until<boolean>("一覧に会話が出る", `document.querySelector('${link(id)}') !== null`, (value) => value);
  browser.eval<boolean>(HIDE_TAB);
  browser.click(link(id));
  await browser.until("会話の読み込み", ROOT, (root) => root?.id === id && root.loaded === "true");
  await stays("裏のタブで開いている間は、未読のまま", id);

  // 一覧のシートが被さっている間も読んでいない。
  browser.click('[data-testid="attention-button"]');
  await panel(true);
  browser.eval<boolean>(SHOW_TAB);
  await sleep(UNREAD_HOLD_MS);
  run.check("対応待ちの一覧が被さっている間は、未読のまま", await unreadIn(state, id));
  const before = browser.eval<{ reviews: number; count: number }>(`({ reviews: ${reviews}, count: ${ATTENTION}.count })`);
  browser.press("Escape");
  await panel(false);
  await goes("開いて末尾が見えると、行の未読の印が消える", id);
  const after = await browser.until<{ reviews: number; count: number; title: string }>("見出しの数", `({ reviews: ${reviews}, count: ${ATTENTION}.count, title: document.title })`, (value) => value.count === before.count - 1);
  run.check("見出しの未読の数とタブの題も1つ減る", after.reviews === before.reviews - 1 && after.title.startsWith(`(${after.count}) `), JSON.stringify({ before, after }));
  browser.screenshot("02-read");

  // 読んだ後の新しい完了は、また未読になる。狭い画面でアクティビティが被さっていれば読んでいない。
  await run.send("同時に2件頼む");
  await run.newConversation();
  await finishedElsewhere(run, id);
  await browser.until<boolean>("また未読の印が出る", rowUnread(id), (value) => value);
  run.check("既読の後に終わった仕事は、また未読になる", true);
  browser.eval<boolean>(HIDE_TAB);
  browser.click(link(id));
  await browser.until("会話の読み込み", ROOT, (root) => root?.id === id && root.loaded === "true");
  // 低い画面では、重ねたアクティビティが返事の末尾まで隠す。
  browser.viewport(390, 500, 2);
  await sleep(500);
  run.openActivity();
  browser.eval<boolean>(SHOW_TAB);
  await sleep(UNREAD_HOLD_MS);
  run.check("アクティビティが末尾に被さっている間は、未読のまま", await unreadIn(state, id));
  browser.screenshot("02-covered");
  browser.click(TOGGLE_BAR);
  await sleep(UNREAD_HOLD_MS);
  run.check("アクティビティを閉じて末尾が見えると、既読になる", !(await unreadIn(state, id)));
  browser.viewport(1440, 900);

  // 上にさかのぼって読んでいる間に終わった返事は、末尾に戻るまで未読のまま。
  await run.newConversation();
  browser.viewport(1440, 500);
  await run.send("長文を書いて");
  const long = await run.createdId();
  await browser.until<EndGap>("画面の高さを超える", END_GAP, (value) => value.overflow > 300, 30_000);
  browser.mouse(720, 200, -5000);
  await browser.until<EndGap>("上にさかのぼる", END_GAP, (value) => value.gap > 200);
  await run.status("done", 60_000);
  await finishedElsewhere(run, long);
  await browser.until<boolean>("未読の印が出る", rowUnread(long), (value) => value);
  await stays("上にさかのぼっている間に終わった返事は、未読のまま", long);
  run.check("末尾は画面の外にある", browser.eval<EndGap>(END_GAP).gap > 200);
  browser.screenshot("02-scrolled-up");
  browser.click(".aui-thread-scroll-to-bottom");
  await goes("末尾に戻ると既読になる", long);

  // 見ている間に終わった返事は、そのまま既読になる。
  await run.send("短く答えて");
  await run.status("done");
  await sleep(UNREAD_HOLD_MS);
  run.check("末尾を見ている間に終わった返事は、既読になる", !(await unreadIn(state, long)));
  browser.viewport(1440, 900);

  // 読み直しと立て直しの後も、既読は残る。
  browser.open("/");
  await restartServer(state);
  browser.open("/");
  await browser.until<boolean>("一覧に会話が出る", `document.querySelector('${link(id)}') !== null`, (value) => value);
  run.check("立て直しと読み直しの後も、読んだ会話は未読に戻らない", !(await unreadIn(state, id)) && !(await unreadIn(state, long)));
}
