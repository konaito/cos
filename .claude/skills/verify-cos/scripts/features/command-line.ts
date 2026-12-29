import { sleep } from "../lib/process.ts";
import type { Run } from "../lib/run.ts";

// 作業の履歴のコマンドの箱。折り返さず1行で出し、はみ出した分は箱の中だけを横に動かして読む。
const COMMAND_END = "ここがコマンドの終わり";
type Line = { height: number; overflow: number; inside: boolean; full: boolean; left: number; tab: number };
const SCROLL_LINES = `[...document.querySelectorAll('[data-part="scroll-line"]')].filter((e) => e.checkVisibility()).map((e) => { const box = e.getBoundingClientRect(); const around = (e.closest("[data-job-id]") ?? e.closest('[data-slot="tool-call"]'))?.getBoundingClientRect(); return { height: Math.round(box.height), overflow: e.scrollWidth - e.clientWidth, inside: !around || box.right <= around.right + 0.5, full: e.textContent.includes("${COMMAND_END}"), left: Math.round(e.scrollLeft), tab: e.tabIndex }; })`;
const PROBE = '[data-probe="long-command"]';
const MARK_LONG = `(() => { const box = [...document.querySelectorAll('[data-part="job-list"] [data-part="scroll-line"]')].find((e) => e.checkVisibility() && e.textContent.startsWith("echo ")); box?.setAttribute("data-probe", "long-command"); return box !== undefined; })()`;
const PROBED = `(() => { const e = document.querySelector('${PROBE}'); return { left: Math.round(e.scrollLeft), full: e.textContent.includes("${COMMAND_END}"), focused: document.activeElement === e, height: Math.round(e.getBoundingClientRect().height) }; })()`;
type Probed = { left: number; full: boolean; focused: boolean; height: number };
const BAR_SPILL = `(() => { const scroll = document.querySelector('[data-part="bot-bar-scroll"]'); return { side: scroll.scrollWidth - scroll.clientWidth, page: document.documentElement.scrollWidth - innerWidth, left: scroll.scrollLeft }; })()`;

export async function driveCommandLine(run: Run): Promise<void> {
  const { browser } = run;
  const size = browser.eval<[number, number]>("[innerWidth, innerHeight]");
  const look = async (name: string) => {
    for (const [width, height, label] of [[size[0], size[1], "wide"], [390, 700, "narrow"]] as const) {
      browser.viewport(width, height, label === "narrow" ? 2 : 1);
      await sleep(600);
      const lines = browser.eval<Line[]>(SCROLL_LINES);
      const spill = browser.eval<{ side: number; page: number; left: number }>(BAR_SPILL);
      const oneLine = lines.length > 0 && lines.every((line) => line.height === lines[0]!.height && line.height < 30 && line.inside);
      run.check(`${name}（${label}）: 箱はどれも同じ高さの1行で、カードとパネルは横にはみ出さない`, oneLine && lines.some((line) => line.overflow > 0 && line.tab === 0) && spill.side <= 0 && spill.page <= 0 && spill.left === 0, JSON.stringify({ lines, spill }));
      browser.screenshot(`11-command-${name}-${label}`);
    }
    browser.viewport(...size);
    await sleep(600);
  };

  await run.newConversation();
  await run.send("長いコマンドを頼む");
  const id = await run.createdId();
  run.openActivity();
  await browser.until<boolean>("長いコマンドが畳んだカードに出る", MARK_LONG, (found) => found, 30_000);
  run.same("流れで受け取った直後は、途中まで", browser.eval<Probed>(PROBED).full, false);
  browser.focus(PROBE);
  const full = await browser.until<Probed>("箱を選ぶと全文になる", PROBED, (value) => value.full, 5000);
  for (let n = 0; n < 5; n++) browser.press("ArrowRight");
  const moved = await browser.until<Probed>("矢印キーで箱の中が動く", PROBED, (value) => value.left > 0, 5000);
  run.check("キーボードで箱を選んで横に読める", full.focused && moved.focused, JSON.stringify({ full, moved }));
  // 矢印キーの送りは滑らかに動くので、止まってから位置を決める。
  await sleep(1000);
  const before = browser.eval<number>(`(document.querySelector('${PROBE}').scrollLeft = 200, document.querySelectorAll('[data-part="live"] > li').length)`);
  await browser.until<number>("履歴が増える", `document.querySelectorAll('[data-part="live"] > li').length`, (count) => count > before, 20_000);
  run.same("履歴が増えても、読んでいる位置は戻らない", browser.eval<Probed>(PROBED).left, 200);
  await look("running");
  await run.settled(60_000);

  // 開き直すと、また省いて受け取る。開いた会話の行は、横に動かすだけで全文になる。
  await run.openConversation(id);
  run.openCards();
  const transcript = '[data-part="job-list"] [data-part="transcript"]';
  if (!browser.eval<boolean>(`document.querySelector('${transcript}').open`)) browser.click(`${transcript} > summary`);
  await browser.until<boolean>("長いコマンドがbotの記録に出る", MARK_LONG, (found) => found, 10_000);
  run.same("開き直した直後は、途中まで", browser.eval<Probed>(PROBED).full, false);
  browser.eval<boolean>(`(document.querySelector('${PROBE}').scrollLeft = 120, true)`);
  const read = await browser.until<Probed>("横に動かすと全文になる", PROBED, (value) => value.full, 5000);
  run.same("全文に替わっても、位置は変わらない", read.left, 120);
  browser.eval<boolean>(`(document.querySelector('${PROBE}').scrollLeft = 100000, true)`);
  browser.screenshot("12-command-end");
  await look("done");

  const row = `[data-tool-id]:has(> [data-slot="tool-call-row"] ${PROBE})`;
  const expanded = `document.querySelector('${row} button').getAttribute("aria-expanded")`;
  browser.click(PROBE);
  run.same("箱を押すと、前と同じく開く", browser.eval<string>(expanded), "true");
  browser.focus(`${row} button`);
  browser.press("Enter");
  run.same("開くボタンはキーボードでも使える", browser.eval<string>(expanded), "false");

  // 箱の上で縦に送ると、パネルが送られる。
  browser.viewport(size[0], 360, 1);
  await sleep(600);
  const at = browser.eval<{ x: number; y: number; top: number }>(`(() => { const e = document.querySelector('${PROBE}'); e.scrollIntoView({ block: "center" }); const box = e.getBoundingClientRect(); return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2), top: document.querySelector('[data-part="bot-bar-scroll"]').scrollTop }; })()`);
  browser.mouse(at.x, at.y, at.top > 40 ? -200 : 200);
  await browser.until<number>("箱の上の縦の送りがパネルに届く", `document.querySelector('[data-part="bot-bar-scroll"]').scrollTop`, (top) => top !== at.top, 5000);
  run.check("箱は縦の送りを止めない", true);
  browser.viewport(...size);
  await sleep(600);
}
