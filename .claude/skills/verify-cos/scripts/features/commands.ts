import { probe } from "../lib/browser.ts";
import { sleep } from "../lib/process.ts";
import { Run } from "../lib/run.ts";
import { readLog } from "../lib/server.ts";

type Block = { status: string; blocked: string | null; button: boolean; facts: string; output: string };
const BLOCKS = probe<Block[]>(`[...document.querySelectorAll('[data-part="shell-block"]')].map((b) => ({
  status: b.dataset.commandStatus, blocked: b.dataset.blocked ?? null, button: !!b.querySelector('[data-testid="run-command"]:not(:disabled), [data-testid="stop-command"]'),
  facts: b.querySelector('[data-part="command-facts"]')?.textContent ?? "", output: b.querySelector('[data-part="command-output"] pre')?.textContent ?? "" }))`);
// 会話欄の末尾で、入力欄の下に残る高さと、ページ全体と横のはみ出し。
const LAYOUT = probe<{ below: number; page: number; wide: number }>(`(() => {
  const view = document.querySelector('[data-slot="aui_thread-viewport"]'); view.style.scrollBehavior = "auto"; view.scrollTop = view.scrollHeight;
  const composer = document.querySelector('[data-slot="aui_composer-shell"]').getBoundingClientRect();
  return { below: Math.round(innerHeight - composer.bottom), page: document.documentElement.scrollHeight - innerHeight, wide: view.scrollWidth - view.clientWidth };
})()`);
// 上の帯の並び。
type Header = { buttons: string[]; lefts: number[]; gap: number | null; sizes: string[]; mark: boolean; markBefore: boolean; overlap: boolean; codeInset: number };
const HEADERS = probe<Header[]>(`[...document.querySelectorAll('[data-part="shell-block"]')].map((b) => {
  const head = b.querySelector('[data-part="shell-header"]');
  const buttons = [...head.querySelectorAll('button')];
  const rects = buttons.map((e) => e.getBoundingClientRect());
  const mark = head.querySelector('[data-part="command-mark"]')?.getBoundingClientRect();
  const parts = [head.querySelector('[data-part="shell-language"]').getBoundingClientRect(), ...(mark ? [mark] : []), ...rects];
  return {
    buttons: buttons.map((e) => e.dataset.testid), lefts: rects.map((r) => Math.round(r.left)),
    gap: rects.length === 2 ? Math.round(rects[1].left - rects[0].right) : null,
    sizes: rects.map((r) => Math.round(r.width) + "x" + Math.round(r.height)), mark: !!mark,
    markBefore: !mark || mark.right <= rects[0].left,
    overlap: parts.some((r, i) => i > 0 && r.left < parts[i - 1].right - 0.5),
    codeInset: Math.round(b.querySelector('[data-part="shell-code"]').getBoundingClientRect().left - head.getBoundingClientRect().left) };
})`);
const ASSISTANTS = probe<number>(`document.querySelectorAll('[data-role="assistant"]').length`);

export async function driveCommands(run: Run): Promise<void> {
  const { browser, state } = run;
  await run.openHome();
  await run.send("コマンド例を出して");
  const id = await run.createdId();
  await run.settled();

  const at = (nth: number, inner: string) => {
    browser.eval(`(document.querySelectorAll('[data-part="shell-block"]')[${nth}].dataset.nth = "${nth}", true)`);
    const selector = `[data-part="shell-block"][data-nth="${nth}"] ${inner}`;
    browser.eval(`(document.querySelector('${selector}').scrollIntoView({ block: "center", behavior: "instant" }), true)`);
    browser.click(selector);
  };
  const block = (nth: number) => browser.eval(BLOCKS)[nth]!;
  const until = (nth: number, status: string) => browser.until(`ブロック${nth}が${status}`, BLOCKS, (blocks) => blocks[nth]?.status === status, 30_000);
  const look = (nth: number, name: string) => {
    browser.eval(`(document.querySelectorAll('[data-part="shell-block"]')[${nth}].scrollIntoView({ block: "center", behavior: "instant" }), true)`);
    browser.screenshot(name);
  };

  run.same(
    "シェルのブロックだけに出し、埋める場所、対話、見えない文字にはボタンが無い",
    browser.eval(BLOCKS).map((each) => [each.button, each.blocked]),
    [[true, null], [true, null], [true, null], [true, null], [false, "placeholder"], [false, "interactive"], [false, "hidden"]],
  );
  look(6, "01-blocked");

  const idle = browser.eval(HEADERS);
  run.same(
    "上の帯は再生、コピーの順で、動かせないブロックはコピーだけ",
    idle.map((each) => each.buttons),
    [...Array(4).fill(["run-command", "copy-command"]), ...Array(3).fill(["copy-command"])],
  );
  run.check("再生とコピーは同じ大きさで隣どうし、コードは左端から出る", idle.every((each) => new Set(each.sizes).size === 1 && each.codeInset === 0 && (each.gap === null || (each.gap >= 0 && each.gap <= 4))), JSON.stringify(idle));
  const steady = (nth: number, status: string) => {
    const now = browser.eval(HEADERS)[nth]!;
    run.check(`${status}の印は再生の左に出て、ボタンは動かない`, now.mark && now.markBefore && !now.overlap && JSON.stringify(now.lefts) === JSON.stringify(idle[nth]!.lefts), JSON.stringify({ idle: idle[nth], now }));
  };

  const before = browser.eval(ASSISTANTS);
  at(0, '[data-testid="run-command"]');
  await until(0, "running");
  await browser.until("実行中の出力が流れる", BLOCKS, (blocks) => blocks[0]!.output.includes("始め"));
  run.check("実行中は停止ボタンに替わる", browser.eval<boolean>(`!!document.querySelector('[data-nth="0"] [data-testid="stop-command"]')`));
  steady(0, "実行中");
  look(0, "02-running");
  await until(0, "done");
  run.check("成功の終了コードと時間が出る", /成功 · 終了コード 0 · .+秒/.test(block(0).facts), block(0).facts);
  run.check("出力が1つにつながる", block(0).output.includes("始め\n終わり"), block(0).output);
  await browser.until("持ち主が打たなくても CoS が続ける", ASSISTANTS, (count) => count > before);
  await run.settled();
  steady(0, "成功");
  look(0, "03-done");

  at(1, '[data-testid="run-command"]');
  await until(1, "failed");
  run.check("失敗の終了コードが出る", /失敗 · 終了コード [1-9]/.test(block(1).facts), block(1).facts);
  steady(1, "失敗");
  look(1, "04-failed");
  await run.settled();

  at(2, '[data-testid="run-command"]');
  await until(2, "running");
  await sleep(500);
  at(2, '[data-testid="stop-command"]');
  await until(2, "stopped");
  run.check("止めた後の行は動かない", !block(2).output.includes("ここは出ない"), block(2).output);

  at(3, '[data-testid="run-command"]');
  await until(3, "done");
  await run.settled();
  const scrolls = browser.eval<boolean>(`(() => { const pre = document.querySelector('[data-nth="3"] [data-part="command-output"] pre'); return pre.scrollHeight > pre.clientHeight && pre.clientHeight <= 300; })()`);
  run.check("長い出力は枠の中で送る", scrolls);
  const wide = browser.eval(LAYOUT);
  run.check("長い出力があっても、下に空白が出ない", wide.page <= 0 && wide.below < 100 && wide.wide <= 0, JSON.stringify(wide));
  browser.screenshot("05-bottom");

  const kept = browser.eval(BLOCKS).map(({ status, output }) => [status, output]);
  await run.openConversation(id);
  run.same("読み込み直しても、状態と出力が残る", browser.eval(BLOCKS).map(({ status, output }) => [status, output]), kept);
  at(0, '[data-testid="toggle-output"]');
  run.same("たためる", browser.eval<number>(`document.querySelectorAll('[data-nth="0"] [data-part="command-output"] pre').length`), 0);
  at(0, '[data-testid="toggle-output"]');
  at(1, '[data-testid="clear-output"]');
  await browser.until("消すと出力のセルが無くなる", probe<boolean>(`!document.querySelectorAll('[data-part="shell-block"]')[1].querySelector('[data-part="command-output"]')`), (gone) => gone);
  at(0, '[data-testid="run-command"]');
  await until(0, "running");
  await until(0, "done");
  run.check("同じボタンで動かし直せる", block(0).output.includes("始め\n終わり"));
  await run.settled();

  const log = readLog(state, id);
  run.check("控えに、実行の始まりと終わり、CoS への知らせが残る", log.some((event) => event.kind === "command_finished") && log.some((event) => event.kind === "notices" && (event.commandIds?.length ?? 0) > 0));

  browser.viewport(390, 844);
  await sleep(500);
  look(0, "06-narrow");
  look(3, "07-narrow-long");
  const narrow = browser.eval(LAYOUT);
  run.check("狭い画面でも、横にはみ出さず、下に空白が出ない", narrow.page <= 0 && narrow.wide <= 0 && narrow.below < 130, JSON.stringify(narrow));
  const headers = browser.eval(HEADERS);
  run.check("狭い画面でも、帯の言語名、印、ボタンが重ならない", headers.every((each) => !each.overlap && each.markBefore), JSON.stringify(headers));
  run.noErrors();
}
