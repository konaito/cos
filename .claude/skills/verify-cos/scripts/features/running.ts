import { BAR, BAR_LAYOUT, INPUT, TOGGLE_BAR } from "../lib/page.ts";
import { sleep } from "../lib/process.ts";
import { Run } from "../lib/run.ts";
import { probe } from "../lib/browser.ts";

// 低い画面や長い入力で、重ねたバーが入力欄にかからず、バーの中身は送って読めること。
const LOW_SCREENS: Array<[number, number]> = [[844, 390], [667, 375], [390, 500]];
const LOW_LAYOUT = probe<LowLayout>(`(() => {
  const bar = document.querySelector('[data-part="bot-bar"]').getBoundingClientRect();
  const input = document.querySelector('[data-testid="composer-input"]').getBoundingClientRect();
  const scroll = document.querySelector('[data-part="bot-bar-scroll"]');
  scroll.scrollTop = scroll.scrollHeight;
  const last = [...scroll.querySelectorAll('[data-job-id]')].at(-1).getBoundingClientRect();
  const view = scroll.getBoundingClientRect();
  const scrolled = last.bottom <= view.bottom + 1;
  scroll.scrollTop = 0;
  return { covered: bar.left >= input.right ? 0 : Math.max(0, Math.round(bar.bottom - input.top)), view: Math.round(view.height), scrolled, lines: Math.round(input.height) };
})()`);
type LowLayout = { covered: number; view: number; scrolled: boolean; lines: number };
// 8行の入力では空きが足りない画面がある。重なり方を、同じ画面でバーを main の寸法（40dvh、16rem）にした場合と比べる。
const COVER_AGAINST_MAIN = probe<{ pr: Cover; main: Cover }>(`(() => {
  const bar = document.querySelector('[data-part="bot-bar"]');
  const input = document.querySelector('[data-testid="composer-input"]');
  const measure = () => {
    const a = bar.getBoundingClientRect();
    const b = input.getBoundingClientRect();
    const width = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
    const height = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    return { area: Math.round(width * height), height: width ? Math.round(height) : 0, width: Math.round(a.width), topCenterHitsInput: input.contains(document.elementFromPoint(b.left + b.width / 2, b.top + 1)) };
  };
  const pr = measure();
  Object.assign(bar.style, { maxHeight: "40dvh", width: "min(16rem, calc(100% - 1rem))" });
  const main = measure();
  bar.style.maxHeight = bar.style.width = "";
  return { pr, main };
})()`);
type Cover = { area: number; height: number; width: number; topCenterHitsInput: boolean };

async function checkLowScreens(run: Run): Promise<void> {
  const { browser } = run;
  for (const [width, height] of LOW_SCREENS) {
    browser.viewport(width, height, 2);
    for (const lines of [1, 4]) {
      browser.fill(INPUT, Array.from({ length: lines }, (_, i) => `${i + 1}行目`).join("\n"));
      await sleep(400);
      const low = browser.eval(LOW_LAYOUT);
      run.check(`${width}x${height}の${lines}行の入力で、バーが入力欄にかからず、中身を送って読める`, low.covered === 0 && low.view >= 40 && low.scrolled, JSON.stringify(low));
      browser.screenshot(`06-low-${width}x${height}-${lines}`);
    }
    browser.fill(INPUT, Array.from({ length: 8 }, (_, i) => `${i + 1}行目`).join("\n"));
    await sleep(400);
    const { pr, main } = browser.eval(COVER_AGAINST_MAIN);
    run.check(
      `${width}x${height}の8行の入力で、バーが入力欄を覆う広さ、高さ、幅がmain以下で、入力欄の上端中央を押せる`,
      pr.area <= main.area && pr.height <= main.height && (pr.area === 0 || pr.width <= main.width) && pr.topCenterHitsInput,
      JSON.stringify({ pr, main }),
    );
    browser.screenshot(`06-low-${width}x${height}-8`);
    const header = '[data-part="job-list"] > [data-job-id] > [data-slot="task-card-header"] > button';
    const expanded = `document.querySelector('${header}').getAttribute("aria-expanded")`;
    browser.click(header);
    run.same(`${width}x${height}でも、バーのカードを押して開ける`, browser.eval<string>(expanded), "true");
    browser.click(header);
  }
  browser.fill(INPUT, "");
}

const RINGS = probe<Rings>(`(() => {
  const countIn = (root) => { const ring = root?.querySelector('[data-part="running-ring"]'); return ring ? Number(ring.dataset.runningCount) : null; };
  return {
    open: document.querySelector("[data-conversation-id]")?.dataset.conversationId ?? "",
    rows: Object.fromEntries([...document.querySelectorAll("[data-conversation-link]")].map((e) => [e.dataset.conversationLink, countIn(e)]).filter(([, count]) => count !== null)),
    heading: ${BAR}.count,
    bar: ${BAR}.open,
    bots: ${BAR}.bots,
  };
})()`);
const WATCH_RINGS = probe<boolean>(`(() => {
  const read = () => ${RINGS};
  window.__rings = [];
  const push = () => { if (!document.querySelector("[data-conversation-link]")) return; const now = read(); if (JSON.stringify(now) !== JSON.stringify(window.__rings.at(-1))) window.__rings.push(now); };
  push();
  new MutationObserver(push).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-running-count", "data-running-jobs", "data-job-status", "data-conversation-id", "aria-expanded"] });
  return true;
})()`);
const RING_LOOK = probe<RingLook>(`(() => {
  const ring = document.querySelector('[data-conversation-link] [data-part="running-ring"]');
  const row = ring.closest("[data-conversation-link]").getBoundingClientRect();
  const box = ring.getBoundingClientRect();
  const digits = ring.querySelector("span[aria-hidden]")?.getBoundingClientRect();
  return { row: row.height, ring: [box.width, box.height], digits: digits?.width ?? 0, animation: getComputedStyle(ring.querySelector("svg")).animationName };
})()`);
type Rings = { open: string; rows: Record<string, number>; heading: number | null; bar: boolean; bots: Record<string, number> };
type RingLook = { row: number; ring: [number, number]; digits: number; animation: string };

const quiet = (rings: Rings) => rings.heading === null && !rings.bar && Object.keys(rings.bots).length === 0;
const busy = (rings: Rings) => (rings.heading ?? 0) > 0;

// 切り替えた直後は色が移り変わる途中なので、落ち着いてから撮る。
async function shoot({ browser }: Run, name: string): Promise<void> {
  browser.screenshot(`${name}-light`);
  browser.dark(true);
  await sleep(400);
  browser.screenshot(`${name}-dark`);
  browser.dark(false);
  await sleep(400);
}

async function startCrowd(run: Run): Promise<string> {
  const { browser } = run;
  browser.viewport(1440, 900, 3);
  await run.openHome();
  browser.eval(WATCH_RINGS);

  await run.send("大勢に頼む");
  const crowd = await run.createdId();
  const thinking = await browser.until("CoS だけが考えている間の輪", RINGS, (value) => value.rows[crowd] === 0, 5000);
  run.check("bot を呼ぶ前は、行に数字なしの輪が出て、右のバーもボタンも出ない", quiet(thinking), JSON.stringify(thinking));
  await shoot(run, "01-thinking");
  const first = await browser.until("1桁の数", RINGS, (value) => (value.rows[crowd] ?? 0) >= 1 && busy(value));
  run.check("0体から1体になると、右のバーが開く", first.bar, JSON.stringify(first));
  await shoot(run, "02-one-digit-open");
  browser.click(TOGGLE_BAR);
  const closed = browser.eval(RINGS);
  run.check("12体になる前に畳む", !closed.bar && closed.heading !== null && closed.heading < 12, JSON.stringify(closed));
  return crowd;
}

async function showCrowd(run: Run, crowd: string): Promise<void> {
  const { browser } = run;
  const full = await browser.until("12体が動く", RINGS, (value) => value.rows[crowd] === 12, 20_000);
  run.check("畳んだまま増えても開き直さず、ボタンには開いている会話の数が出る", !full.bar && full.heading === 12, JSON.stringify(full));
  await shoot(run, "03-two-digits-closed");
  browser.click(TOGGLE_BAR);
  run.same("開くと、同じ bot が何体動いているかがバーのカードで分かる", browser.eval(RINGS).bots, { "char-counter": 12 });
  await shoot(run, "04-two-digits-open");
  for (const [width, height, name] of [[900, 800, "middle"], [390, 700, "narrow"]] as const) {
    browser.viewport(width, height, 2);
    await sleep(400);
    const layout = browser.eval(BAR_LAYOUT);
    run.check(`幅${width}pxでも、バーが画面に収まり入力欄を塞がない`, layout.inside && layout.clearOfComposer && layout.overflow <= 0, JSON.stringify(layout));
    await shoot(run, `04-${name}-open`);
    browser.click(TOGGLE_BAR);
    run.same(`幅${width}pxでも畳める`, browser.eval(BAR).open, false);
    await shoot(run, `04-${name}-closed`);
    browser.click(TOGGLE_BAR);
  }
  browser.viewport(1440, 900, 3);
  await sleep(400);
  const look = browser.eval(RING_LOOK);
  run.check("行の高さは32pxのままで、2桁の数字が輪の内側に収まる", look.row === 32 && look.ring[1] === 22 && look.digits > 0 && look.digits <= 18, JSON.stringify(look));
  browser.reducedMotion(true);
  run.same("動きを減らす設定では回らない", browser.eval(RING_LOOK).animation, "none");
  browser.reducedMotion(false);
  run.same("ふだんは回る", browser.eval(RING_LOOK).animation, "spin");
}

async function runBeside(run: Run, crowd: string): Promise<void> {
  const { browser } = run;
  await run.newConversation();
  const home = browser.eval(RINGS);
  run.check("会話を開いていないときは、右のバーもボタンも出ず、一覧の行だけに数が出る", quiet(home) && home.rows[crowd] === 12, JSON.stringify(home));
  await run.send("ゆっくり書いて");
  const slow = await run.createdId();
  const other = await browser.until("2つの会話が動く", RINGS, (value) => value.rows[slow] === 0 && value.open === slow, 5000);
  run.check("別の会話で動いている bot は、開いている会話のバーに出ない", quiet(other) && other.rows[crowd] === 12, JSON.stringify(other));
  await shoot(run, "05-other-conversation");

  browser.click(`[data-conversation-link="${crowd}"]`);
  await browser.until("元の会話へ戻る", RINGS, (value) => value.open === crowd && value.bar, 5000);
  browser.click(TOGGLE_BAR);
  browser.click(`[data-conversation-link="${slow}"]`);
  await browser.until("ほかの会話へ移る", RINGS, (value) => value.open === slow, 5000);
  browser.click(`[data-conversation-link="${crowd}"]`);
  const back = await browser.until("もう一度戻る", RINGS, (value) => value.open === crowd && value.heading !== null, 5000);
  run.check("畳んだ会話は、切り替えて戻っても畳んだまま", !back.bar, JSON.stringify(back));
}

async function finishCrowd(run: Run, crowd: string): Promise<void> {
  const { browser } = run;
  await run.settled();
  await browser.until("終わった会話の輪が消える", RINGS, (value) => value.rows[crowd] === undefined, 6000);
  const seen = browser.eval<Rings[]>("window.__rings");
  const counts = seen.map((rings) => rings.rows[crowd] ?? null).filter((count, i, all) => count !== all[i - 1]);
  const peak = counts.indexOf(12);
  const rising = counts.slice(0, peak + 1).filter((count) => count !== null);
  const falling = counts.slice(peak);
  run.check(
    "0体、1体、2体以上と増え、減って消える",
    [0, 1, 2].every((count) => rising.includes(count)) && rising.every((count, i) => i === 0 || count > rising[i - 1]!) && falling.at(-1) === null && falling.slice(0, -1).every((count, i) => i === 0 || (count !== null && count < falling[i - 1]!)),
    JSON.stringify(counts),
  );
  const split = seen.filter((rings) => (rings.heading || null) !== (rings.rows[rings.open] || null));
  run.check("途中のどの時点でも、ボタンの数が開いている会話の行と同じ", split.length === 0, split.length === 0 ? `${seen.length}回の変化` : JSON.stringify(split.slice(0, 3)));
  const finished = browser.eval(RINGS);
  run.check("畳んだまま終わった会話は閉じたままで、開くボタンは残る", !finished.bar && finished.heading === 0, JSON.stringify(finished));
  browser.screenshot("06-finished");
  // 時間がかかるので、bot が終わった後に見る。12枚のカードがあるので、バーは上限の高さまで伸びる。
  browser.click(TOGGLE_BAR);
  await checkLowScreens(run);
  browser.viewport(1440, 900, 3);
  await sleep(600);
  browser.click(TOGGLE_BAR);
}

async function runAgain(run: Run, crowd: string): Promise<void> {
  const { browser } = run;
  await run.send("同時に2件頼む。文字数と逆順");
  const again = await browser.until("0体に戻った会話でまた動く", RINGS, busy, 20_000);
  run.check("いったん0体になった会話は、また1体目が動くと開く", again.bar, JSON.stringify(again));
  browser.click(TOGGLE_BAR);
  browser.open(`/c/${crowd}`);
  const reloaded = await browser.until("読み込み直す", RINGS, busy, 10_000);
  run.check("読み込み直すと、畳んだ記憶は消えて開く", reloaded.bar, JSON.stringify(reloaded));
  await run.settled();
}

async function countNested(run: Run): Promise<void> {
  const { browser } = run;
  const managed = await run.startConversation("マネージャーに頼む。文字数と逆順");
  const nested = await browser.until("マネージャーとワーカー2体が動く", RINGS, (value) => value.rows[managed] === 3, 20_000);
  run.same("bot の下で動く bot も1体と数える", [nested.heading, Object.entries(nested.bots).sort()], [3, [["count-worker", 1], ["counter-manager", 1], ["reverse-worker", 1]]]);
  browser.screenshot("07-nested");
  await run.settled();
  await browser.until("入れ子が終わると輪が消える", RINGS, (value) => value.rows[managed] === undefined && value.heading === 0 && Object.keys(value.bots).length === 0, 6000);
}

export async function driveRunning(run: Run): Promise<void> {
  const crowd = await startCrowd(run);
  await showCrowd(run, crowd);
  await runBeside(run, crowd);
  await finishCrowd(run, crowd);
  await runAgain(run, crowd);
  await countNested(run);
  run.browser.viewport(1440, 900);
  run.noErrors();
  run.offline();
}
