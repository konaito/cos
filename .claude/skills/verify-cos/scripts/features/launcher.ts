import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ConversationSummary } from "../../../../../src/shared/protocol.ts";
import { probe } from "../lib/browser.ts";
import { ROOT } from "../lib/page.ts";
import { sleep } from "../lib/process.ts";
import type { Run } from "../lib/run.ts";
import { api } from "../lib/server.ts";

const INPUT = '[data-testid="launcher-input"]';
type Panel = { value: string; caret: number; rows: string[]; selected: string; best: string | null; status: string; target: string };
const PANEL = probe<Panel>(`(() => { const input = document.querySelector('${INPUT}'); const rows = [...document.querySelectorAll('[data-row]')]; return {
  value: input.value, caret: input.selectionStart, rows: rows.map((e) => e.dataset.row), selected: rows.filter((e) => e.getAttribute('aria-selected') === 'true').map((e) => e.dataset.row).join(),
  best: rows.find((e) => e.dataset.best)?.dataset.row ?? null, status: document.querySelector('[data-part="launcher-status"]').textContent, target: document.querySelector('[data-part="launcher-target"]').dataset.target }; })()`);
const READY = probe<boolean>(`document.activeElement === document.querySelector('${INPUT}') && document.querySelectorAll('[data-row]').length > 0`);
const keydown = (init: object) => `document.querySelector('${INPUT}').dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...${JSON.stringify(init)} }))`;

export async function driveLauncher(run: Run): Promise<void> {
  const { browser, state } = run;
  const log = join(state.runDir, "fake-claude.log");
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => / suggest /.test(line)).length : 0);
  const conversations = async () => (await api<ConversationSummary[]>(state, "/api/conversations")).map(({ id }) => id);
  const said = async (id: string) => (await api<{ kind: string; text?: string }[]>(state, `/api/conversations/${id}/log`)).filter((event) => event.kind === "user_queued").map((event) => event.text);
  const panel = () => browser.eval(PANEL);
  const openLauncher = async () => {
    browser.open("/launcher");
    await browser.untilTrue("ランチャーの入力欄にカーソルがある", READY);
  };
  const judged = (id: string) => browser.until("合う会話が送り先になる", PANEL, (now) => now.target === id, 20_000);
  const arrived = async (before: string[]) => {
    const root = await browser.until("送った会話が開く", ROOT, (now) => now !== null && now.id !== "" && !before.includes(now.id) && now.loaded === "true");
    return root!.id;
  };

  await run.openHome();
  const garden = await run.startConversation("目印の庭の水やりを毎日18時にして");
  await run.settled();

  await openLauncher();
  run.same("打つ前は新しい会話だけで、送り先", [panel().rows, panel().target], [["new"], "new"]);
  browser.screenshot("01-empty");

  let prior = await conversations();
  browser.fill(INPUT, "ゆっくり あいまい 目印の庭");
  await sleep(1500);
  const asking = panel();
  run.check("計算中は新しい会話が送り先", asking.target === "new" && asking.selected === "new" && asking.status !== "", JSON.stringify(asking));
  browser.screenshot("02-asking");
  browser.press("Enter");
  const early = await arrived(prior);
  run.same("計算を待たない Enter は、新しい会話に送る", [await said(early), await said(garden)], [["ゆっくり あいまい 目印の庭"], ["目印の庭の水やりを毎日18時にして"]]);

  await openLauncher();
  browser.fill(INPUT, "あいまい 水やりを毎日18時");
  browser.focus(INPUT);
  browser.eval(`(document.querySelector('${INPUT}').setSelectionRange(3, 3), true)`);
  await judged(garden);
  const promoted = panel();
  run.check("合う会話が先頭で送り先になり、新しい会話は下に残る", promoted.rows[0] === garden && promoted.rows[1] === "new" && promoted.best === garden && promoted.selected === garden, JSON.stringify(promoted));
  run.check("候補が届いても、入力とカーソルは変わらない", promoted.value === "あいまい 水やりを毎日18時" && promoted.caret === 3, `${promoted.value} ${promoted.caret}`);
  browser.screenshot("03-best");
  browser.dark(true);
  browser.screenshot("04-best-dark");
  browser.dark(false);

  prior = await conversations();
  for (const init of [{ keyCode: 229 }, { isComposing: true }, { keyCode: 229, metaKey: true }]) {
    for (const key of ["Enter", "ArrowDown", "Escape"]) browser.eval(keydown({ key, ...init }));
  }
  await sleep(800);
  run.check("変換中のキーでは、送らず、選択も動かない", panel().target === garden && panel().value !== "", JSON.stringify(panel()));
  run.same("変換中の Enter で会話は増えない", await conversations(), prior);

  browser.press("ArrowDown");
  run.same("下キーで新しい会話を選ぶ", panel().target, "new");
  browser.press("ArrowUp");
  browser.press("ArrowDown");
  browser.fill(INPUT, "あいまい 水やりを毎日18時 追記");
  await sleep(3000);
  run.same("自分で選んだ後は、判定が届いても選択は変わらない", [panel().rows[0], panel().target], [garden, "new"]);

  await openLauncher();
  browser.fill(INPUT, "あいまい 水やりを毎日18時 二");
  await judged(garden);
  prior = await conversations();
  browser.press("Meta+Enter");
  const forced = await arrived(prior);
  run.same("合う会話が先頭でも、⌘Enter は新しい会話に送る", await said(forced), ["あいまい 水やりを毎日18時 二"]);

  await openLauncher();
  browser.fill(INPUT, "あいまい 水やりを毎日18時 三");
  await judged(garden);
  const before = calls();
  browser.fill(INPUT, "あいまい 水やりを毎日18時 三？");
  await sleep(2000);
  run.check("末尾の「？」を足しても呼び直さず、先頭の候補は戻らない", calls() === before && panel().rows[0] === garden && panel().target === garden, `${calls()} ${before} ${JSON.stringify(panel())}`);
  browser.screenshot("05-before-send");
  prior = await conversations();
  browser.press("Enter");
  await browser.until("選んだ会話が開く", ROOT, (root) => root?.id === garden && root.loaded === "true");
  run.same("合う会話を Enter で選ぶと、その会話に届く", (await said(garden)).at(-1), "あいまい 水やりを毎日18時 三？");
  run.same("会話は増えない", await conversations().then((now) => now.length), prior.length);

  await openLauncher();
  let asked = calls();
  browser.fill(INPUT, "ゆっくり あいまい 水やりを毎日18時 古い");
  for (let waited = 0; calls() === asked && waited < 40; waited++) await sleep(100);
  browser.fill(INPUT, "まったく別の相談");
  await sleep(6000);
  run.check("遅れて届く古い判定は、先頭にも送り先にもならない", panel().target === "new" && panel().best === null && panel().rows[0] === "new", JSON.stringify(panel()));

  await openLauncher();
  asked = calls();
  browser.abortRequests("/api/launcher/suggest");
  browser.fill(INPUT, "届かないときの相談");
  await sleep(2000);
  run.check("候補の口に届かなくても、新しい会話が送り先", panel().target === "new" && panel().status === "", JSON.stringify(panel()));
  browser.restoreRequests();
  browser.fill(INPUT, "壊れた答えを返す相談");
  await sleep(2000);
  run.check("答えが読めなくても、新しい会話が送り先", panel().target === "new" && calls() === asked + 1, `${JSON.stringify(panel())} ${calls()}`);
  browser.screenshot("06-failed");
  browser.fill(INPUT, "失敗の直後の相談");
  await sleep(2000);
  run.same("失敗の直後は呼び直さない", calls(), asked + 1);
  prior = await conversations();
  browser.press("Enter");
  run.same("失敗した後の Enter は、新しい会話に送る", await said(await arrived(prior)), ["失敗の直後の相談"]);

  await openLauncher();
  browser.abortRequests("/api/conversations");
  browser.fill(INPUT, "送れないときの文");
  browser.press("Enter");
  const failed = await browser.until("送信の失敗が出る", PANEL, (now) => now.status.startsWith("送信できませんでした"), 30_000);
  run.same("送れなかった文は残る", failed.value, "送れないときの文");
  browser.screenshot("07-send-failed");
  browser.restoreRequests();
  prior = await conversations();
  browser.press("Enter");
  run.same("もう一度の Enter で1通だけ届く", await said(await arrived(prior)), ["送れないときの文"]);
  run.same("会話は1件だけ増える", await conversations().then((now) => now.length), prior.length + 1);
  run.offline();
}
