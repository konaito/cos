import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LogEvent } from "../../../../../src/shared/protocol.ts";
import { INPUT, ROOT } from "../lib/page.ts";
import { FIXTURES, REPO } from "../lib/place.ts";
import { sleep } from "../lib/process.ts";
import { Run } from "../lib/run.ts";
import { readLog } from "../lib/server.ts";
import { buildSeeds, writeSeed } from "../seed.ts";
import { spawnSlowRoute } from "../slow-route.ts";
import { probe } from "../lib/browser.ts";

// 会話の末尾を追う動き。末尾にいれば残りは 0px、上を読んでいれば位置は動かない。
const VIEW = `document.querySelector('[data-slot="aui_thread-viewport"]')`;
const PLACE = probe<Place>(`(() => { const v = ${VIEW}; return { top: Math.round(v.scrollTop), gap: Math.round(v.scrollHeight - v.scrollTop - v.clientHeight), height: v.scrollHeight }; })()`);
type Place = { top: number; gap: number; height: number };
// 開いた直後に、既にある発言と道具の行で動きが付いている要素の数。
const FADING = probe<number>(`[...document.querySelectorAll('[data-slot="aui_message-group"] *, [data-part="live"] > li')].filter((e) => getComputedStyle(e).animationName === "enter").length`);
const WATCH_PLACE = probe<boolean>(`(() => { const at = () => ${PLACE}; const first = at(); const seen = (window.__places = { top: [first.top, first.top], gap: [first.gap, first.gap] }); clearInterval(window.__placeTimer); window.__placeTimer = setInterval(() => { const now = at(); seen.top = [Math.min(seen.top[0], now.top), Math.max(seen.top[1], now.top)]; seen.gap = [Math.min(seen.gap[0], now.gap), Math.max(seen.gap[1], now.gap)]; }, 50); return true; })()`);
// ホイールを回す所。狭い画面では右上にアクティビティが重なり、コピーのボタンの上ではスクロールしないことがあるので、下の帯のすぐ上に見えている段落にする。
const WHEEL_AT = probe<{ x: number; y: number }>(`(() => { const limit = document.querySelector(".aui-thread-viewport-footer").getBoundingClientRect().top - 10; const line = [...${VIEW}.querySelectorAll(".aui-md-p")].map((e) => e.getBoundingClientRect()).filter((box) => box.bottom < limit).at(-1); return { x: Math.round(line.left + 10), y: Math.round(line.top + line.height / 2) }; })()`);
type Seen = { top: [number, number]; gap: [number, number] };
const PLACES = probe<Seen>("window.__places");
// 次に開く会話の記録を、先の4割だけ届けて、残りは __release() まで待たせる。
const HOLD_EVENTS = (count: number) => `(() => { const Real = window.EventSource; const held = []; let open = true; window.__release = () => { open = false; window.EventSource = Real; held.splice(0).forEach((run) => run()); return true; }; window.EventSource = class extends Real { set onmessage(handler) { let seen = 0; super.onmessage = (event) => { if (open && ++seen > ${count}) held.push(() => handler(event)); else handler(event); }; } }; return true; })()`;

function longSeed(id: string): Parameters<typeof writeSeed>[1] {
  const delegated = buildSeeds(FIXTURES).find((seed) => seed.id === "c-seed-two-bots")!.events;
  const events = [...delegated];
  let seq = events.length;
  const at = events.at(-1)!.at;
  const push = (body: Record<string, unknown>) => events.push({ ...body, seq: ++seq, at } as LogEvent);
  for (let turn = 1; turn <= 20; turn++) {
    push({ kind: "user", text: `${turn}件目の依頼。長い会話の末尾を確かめる。` });
    push({ kind: "run_started", profile: "seed", model: "claude-haiku-5-5", sessionId: "seed-session", agents: ["cos"] });
    push({ kind: "tool_call", id: `${id}-tool-${turn}`, name: "Bash", input: { command: `echo ${turn}` } });
    push({ kind: "tool_result", id: `${id}-tool-${turn}`, output: `${turn}`, isError: false });
    push({ kind: "text", text: Array.from({ length: 6 }, (_, i) => `${turn}件目の返事の${i + 1}段落目。画面より長い会話にするための文。`).join("\n\n") });
    push({ kind: "run_finished", status: "done", durationMs: 1000 });
  }
  return { id, title: "長い会話", lastStatus: "done", events };
}

async function still(run: Run): Promise<Place> {
  let last = run.browser.eval(PLACE);
  for (let same = 0, i = 0; same < 4 && i < 60; i++) {
    await sleep(250);
    const now = run.browser.eval(PLACE);
    same = JSON.stringify(now) === JSON.stringify(last) ? same + 1 : 0;
    last = now;
  }
  return last;
}

const USERS = probe<number>(`document.querySelectorAll('[data-role="user"]').length`);
const PICTURES = probe<Pictures>(`(() => { const all = [...document.querySelectorAll('[data-part="user-images"] img')]; return { all: all.length, shown: all.filter((image) => image.naturalWidth > 0).length }; })()`);
type Pictures = { all: number; shown: number };
// 画面のいちばん上に見えている発言の位置を見張る。それより上の中身が伸びて scrollTop が変わっても、この発言が止まっていればよい。
const WATCH_READING = probe<boolean>(`(() => { const box = ${VIEW}.getBoundingClientRect(); const line = [...document.querySelectorAll("[data-role]")].find((message) => message.getBoundingClientRect().bottom > box.top + 1); const top = () => Math.round(line.getBoundingClientRect().top); const seen = (window.__reading = [top(), top()]); clearInterval(window.__readingTimer); window.__readingTimer = setInterval(() => { const now = top(); seen[0] = Math.min(seen[0], now); seen[1] = Math.max(seen[1], now); }, 50); return true; })()`);

// 画像は届くまで高さが分からない。届くのを遅らせて、末尾にいる時と上を読んでいる時を確かめる。
async function driveLatePictures(direct: Run, width: number): Promise<void> {
  const id = `c-seed-pictures-${width}`;
  const png = readFileSync(join(REPO, "src", "web", "public", "apple-touch-icon.png"));
  const name = `${new Bun.CryptoHasher("sha256").update(png).digest("hex")}.png`;
  const dir = join(direct.state.home, "conversations", "images");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), png);
  const seed = longSeed(id);
  writeSeed(direct.state.home, { ...seed, title: "画像の多い会話", events: seed.events.map((event) => (event.kind === "user" ? { ...event, images: [name] } : event)) });
  const route = await spawnSlowRoute({ target: direct.state.url, web: process.env.COS_VERIFY_WEB, kbps: 100_000, delayMs: 0 });
  const run = new Run({ ...direct.state, url: route.url }, "scroll", direct.checks);
  const { browser } = run;
  try {
    for (const up of [0, 120, 1500]) {
      await route.reset();
      browser.open("/c/c-seed-plain");
      await browser.until("短い会話の読み込み", ROOT, (root) => root?.id === "c-seed-plain" && root.loaded === "true");
      await route.hold(/^\/api\/images\//, 4000);
      browser.navigate(`/c/${id}`);
      await browser.until("画像の多い会話の読み込み", ROOT, (root) => root?.id === id && root.loaded === "true");
      await sleep(500);
      if (up > 0) {
        const at = browser.eval(WHEEL_AT);
        browser.mouse(at.x, at.y, -up);
        await sleep(700);
      }
      browser.eval(WATCH_READING);
      const early = browser.eval(PICTURES);
      const before = browser.eval(PLACE);
      run.check(`${width}px 画像より先に会話が出る（${up}px 上）`, early.all > 0 && early.shown === 0, JSON.stringify(early));
      await browser.until("画像が届く", PICTURES, ({ all, shown }) => all > 0 && shown === all, 20_000);
      const after = await still(run);
      run.check(`${width}px 画像で会話が伸びた（${up}px 上）`, after.height > before.height, `${before.height} → ${after.height}`);
      if (up === 0) {
        run.check(`${width}px 遅れて画像が届く: 末尾までの残りが 0px`, after.gap <= 1, `残り ${after.gap}px`);
        // 上へ動かした知らせが届く前に、画像で中身が伸びる場合。
        browser.eval(`(() => { const view = ${VIEW}; view.scrollTo({ top: view.scrollTop - 300, behavior: "instant" }); const image = [...view.querySelectorAll('[data-part="user-images"] img')].at(-1); image.style.height = "240px"; return true; })()`);
        const raced = await still(run);
        run.check(`${width}px 上へ動かしたのと同時に画像で伸びても、末尾へ飛ばない`, raced.gap >= 300, `残り ${raced.gap}px`);
      }
      else {
        const [low, high] = browser.eval<[number, number]>("window.__reading");
        run.check(`${width}px ${up}px 上を読んでいる時、上で遅れて届いた画像で、見えている発言が動かない`, before.gap > 20 && after.gap > 20 && high - low <= 1, `発言の位置 ${low}〜${high}、残り ${before.gap} → ${after.gap}px`);
      }
    }
  } finally {
    route.stop();
  }
}

const LINES = Array.from({ length: 12 }, (_, i) => `${i + 1}行目の書きかけ`).join("\n");

// 1つの幅で長い会話を読む人。末尾にいるか、位置が動いていないかを見る。
class Reader {
  readonly id: string;
  readonly split: string;

  constructor(
    readonly run: Run,
    readonly width: number,
  ) {
    this.id = `c-seed-long-${width}`;
    this.split = `c-seed-split-${width}`;
    writeSeed(run.state.home, longSeed(this.id));
    writeSeed(run.state.home, longSeed(this.split));
  }

  async loaded(id: string): Promise<void> {
    await this.run.browser.until(`会話 ${id} の読み込み`, ROOT, (root) => root?.id === id && root.loaded === "true");
  }

  async replying(): Promise<void> {
    await this.run.browser.until("返事が始まる", ROOT, (root) => root?.id === this.id && root.status === "running");
  }

  async sendFromElsewhere(text: string): Promise<void> {
    const response = await fetch(`${this.run.state.url}/api/conversations/${this.id}/messages`, { method: "POST", headers: { "content-type": "application/json", origin: this.run.state.url }, body: JSON.stringify({ messageId: crypto.randomUUID(), text }) });
    if (!response.ok) throw new Error(`別の接続からの送信が失敗した: ${response.status}`);
  }

  wheel(delta: number): void {
    const at = this.run.browser.eval(WHEEL_AT);
    this.run.browser.mouse(at.x, at.y, delta);
  }

  jumpButton(): boolean {
    return this.run.browser.eval<boolean>(`!document.querySelector(".aui-thread-scroll-to-bottom").disabled`);
  }

  async atEnd(step: string): Promise<void> {
    const place = await still(this.run);
    this.run.check(`${this.width}px ${step}: 末尾までの残りが 0px`, place.gap <= 1, `残り ${place.gap}px`);
  }

  unmoved(step: string): void {
    const seen = this.run.browser.eval(PLACES);
    this.run.check(`${this.width}px 上を読んでいる時、${step}で位置が動かない`, seen.top[1] - seen.top[0] <= 1, `scrollTop ${seen.top[0]}〜${seen.top[1]}`);
  }

  followed(step: string): void {
    const seen = this.run.browser.eval(PLACES);
    this.run.check(`${this.width}px ${step}: 途中もずっと末尾`, seen.gap[1] <= 1, `残りの最大 ${seen.gap[1]}px`);
  }
}

async function openLong(reader: Reader): Promise<void> {
  const { run, width, id } = reader;
  const { browser } = run;
  await run.openConversation(id);
  run.same(`${width}px 開いた直後に、薄い状態から出る発言や道具の行が無い`, browser.eval(FADING), 0);
  await reader.atEnd("長い会話を開く");

  browser.navigate("/c/c-seed-plain");
  await reader.loaded("c-seed-plain");
  browser.navigate(`/c/${id}`);
  await reader.loaded(id);
  await reader.atEnd("切り替え");
  browser.open(`/c/${id}`);
  await reader.loaded(id);
  await reader.atEnd("再読み込み");
}

async function receiveInPieces(reader: Reader): Promise<void> {
  const { run, width, split } = reader;
  const { browser, state } = run;
  browser.navigate("/c/c-seed-plain");
  await reader.loaded("c-seed-plain");
  // 一度開いた会話は続きだけを受け取るので、まだ開いていない会話を使う。
  browser.eval(HOLD_EVENTS(Math.floor(readLog(state, split).length * 0.4)));
  browser.navigate(`/c/${split}`);
  const early = await browser.until("先の分が出る", USERS, (count) => count > 0);
  run.check(`${width}px 記録の残りはまだ届いていない`, early < 21, `${early}件`);
  await reader.atEnd("記録の先の分だけ届いた");
  browser.eval("window.__release()");
  await browser.until("残りが出る", USERS, (count) => count === 21);
  await reader.atEnd("記録の残りが後から届いた");
}

async function growComposer(reader: Reader): Promise<void> {
  const { run, id } = reader;
  const { browser } = run;
  browser.navigate(`/c/${id}`);
  browser.fill(INPUT, LINES);
  await reader.atEnd("末尾で入力欄を12行に伸ばす");
  browser.open(`/c/${id}`);
  await reader.loaded(id);
  await reader.atEnd("下書き12行の復元");
  run.clearInput();
  await reader.atEnd("入力欄が縮む");
}

async function followOwnReply(reader: Reader): Promise<void> {
  const { run } = reader;
  const { browser } = run;
  browser.eval(WATCH_PLACE);
  await run.send("長文を書いて");
  await reader.atEnd("自分が送った直後");
  await run.status("done", 60_000);
  reader.followed("長い返事が流れる間");
  await reader.atEnd("返事の後");
}

async function stayWhileOthersWrite(reader: Reader): Promise<void> {
  const { run, width } = reader;
  const { browser } = run;
  for (const delta of [-80, -900]) {
    browser.eval(`(${VIEW}.scrollTo({ top: ${VIEW}.scrollHeight, behavior: "instant" }), true)`);
    await still(run);
    run.same(`${width}px 末尾では「↓」を出さない`, reader.jumpButton(), false);
    reader.wheel(delta);
    const up = await still(run);
    run.check(`${width}px ホイールで ${-delta}px 上へ動かせる`, up.gap > 20, `残り ${up.gap}px`);
    run.same(`${width}px ${-delta}px 上では「↓」が出る`, reader.jumpButton(), true);

    browser.eval(WATCH_PLACE);
    await reader.sendFromElsewhere("ゆっくり書いて");
    await reader.replying();
    await run.status("done", 60_000);
    await still(run);
    reader.unmoved(`別の接続からの文と返事の流れ（${-delta}px 上）`);
  }
}

async function stayWhileComposerGrows(reader: Reader): Promise<void> {
  const { run } = reader;
  const { browser } = run;
  browser.eval(WATCH_PLACE);
  browser.fill(INPUT, LINES);
  await still(run);
  run.clearInput();
  await still(run);
  reader.unmoved("入力欄の高さの変化");
}

async function stayWhileBotsReport(reader: Reader): Promise<void> {
  const { run, width, id } = reader;
  const { browser, state } = run;
  await reader.sendFromElsewhere("3体に頼む");
  await reader.replying();
  await run.status("done");
  const before = await still(run);
  reader.wheel(before.gap < 500 ? -900 : -10);
  await still(run);
  browser.eval(WATCH_PLACE);
  const replies = () => readLog(state, id).filter((event) => event.kind === "run_started").length;
  const startedRuns = replies();
  await run.settled(150_000);
  run.check(`${width}px bot の報告で返事が始まった`, replies() > startedRuns, `${startedRuns} → ${replies()}`);
  await still(run);
  reader.unmoved("bot の報告で始まる返事");
}

async function jumpToEnd(reader: Reader): Promise<void> {
  const { run } = reader;
  const { browser } = run;
  browser.click(".aui-thread-scroll-to-bottom");
  await reader.atEnd("「↓」を押す");
  browser.eval(WATCH_PLACE);
  await reader.sendFromElsewhere("長文を書いて");
  await reader.replying();
  await run.status("done", 60_000);
  await reader.atEnd("「↓」の後はまた追う");
}

async function openWhileBotsRun(reader: Reader): Promise<void> {
  const { run, width, id } = reader;
  const { browser } = run;
  await reader.sendFromElsewhere("3体に頼む");
  await reader.replying();
  browser.navigate("/c/c-seed-plain");
  await reader.loaded("c-seed-plain");
  browser.navigate(`/c/${id}`);
  await reader.loaded(id);
  await browser.until<number>("bot の途中の行が出る", `document.querySelectorAll('[data-part="live"] > li').length`, (count) => count > 0);
  run.same(`${width}px bot が動く会話を開いた直後に、薄い状態から出る行が無い`, browser.eval(FADING), 0);
  await reader.atEnd("bot が動く会話を開く");
  await run.settled(150_000);
  await reader.atEnd("bot が動く会話を開いて待つ");
  browser.screenshot(`01-end-${width}`);
}

async function followJobLink(reader: Reader): Promise<void> {
  const { run, width, id } = reader;
  const { browser, state } = run;
  const jobId = readLog(state, id).find((event) => event.kind === "job_started")!;
  const anchor = jobId.kind === "job_started" ? `job-${jobId.jobId}` : "";
  browser.navigate("/c/c-seed-plain");
  await reader.loaded("c-seed-plain");
  browser.navigate(`/c/${id}#${anchor}`);
  await reader.loaded(id);
  await sleep(1500);
  const card = browser.eval<{ top: number; from: number; to: number }>(`(() => { const list = document.querySelector('[data-part="bot-bar-scroll"]').getBoundingClientRect(); return { top: Math.round(document.getElementById(${JSON.stringify(anchor)}).getBoundingClientRect().top), from: Math.round(list.top), to: Math.round(list.bottom) }; })()`);
  run.check(`${width}px #job- の指定では、アクティビティのそのカードへ移る`, card.top >= card.from - 1 && card.top < card.to && card.to > card.from, JSON.stringify(card));
  await reader.atEnd("#job- の指定で開いた会話");
}

// アクティビティのカードがあふれる低い画面で、どこを回してもページ全体は動かない。
const PAGE = probe<{ over: number; y: number; hidden: number; below: number }>(`(() => { const list = document.querySelector('[data-part="bot-bar-scroll"]'); return { over: document.scrollingElement.scrollHeight - innerHeight, y: Math.round(scrollY), hidden: list.scrollHeight - list.clientHeight, below: Math.round(innerHeight - document.querySelector("main").getBoundingClientRect().bottom) }; })()`);
async function keepPageStill({ run, width }: Reader): Promise<void> {
  const { browser } = run;
  browser.viewport(width, 500);
  await sleep(500);
  const panel = browser.eval<{ x: number; y: number }>(`(() => { const box = document.querySelector('[data-part="bot-bar-scroll"]').getBoundingClientRect(); return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) }; })()`);
  for (const [place, at] of [["見出し", { x: Math.round(width / 2), y: 24 }], ["アクティビティ", panel]] as const) {
    // 1回目で端まで送り、2回目で端の先へ回し続ける。
    for (let i = 0; i < 2; i++) {
      browser.mouse(at.x, at.y, 3000);
      await sleep(700);
    }
    const page = browser.eval(PAGE);
    run.check(`${width}px ${place}の上で回し続けても、ページ全体は動かず、下に空白が出ない`, page.hidden > 0 && page.over <= 0 && page.y === 0 && page.below === 0, JSON.stringify(page));
  }
  browser.screenshot(`07-page-${width}`);
}

// 待ちの文が多くても、どこを回しても入力欄は下端の近くに残る。
const QUEUED = 30;
const QUEUE = probe<Queue>(`(() => { const list = document.querySelector('[data-part="queued-messages"]'); const input = document.querySelector('[data-testid="composer-input"]').getBoundingClientRect(); return { rows: list.querySelectorAll("[data-queued-message]").length, hidden: list.scrollHeight - list.clientHeight, top: Math.round(list.scrollTop), below: Math.round(innerHeight - input.bottom), over: document.scrollingElement.scrollHeight - innerHeight, y: Math.round(scrollY) }; })()`);
type Queue = { rows: number; hidden: number; top: number; below: number; over: number; y: number };
// 見えていない物（閉じたアクティビティなど）は null。
const CENTER_OF = (selector: string) => probe<{ x: number; y: number } | null>(`(() => { const box = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect(); return box && box.width > 0 && box.height > 0 ? { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) } : null; })()`);

async function keepComposerWithQueue(reader: Reader): Promise<void> {
  const { run, width } = reader;
  const { browser } = run;
  const heights = width === 1440 ? [900, 600] : [844];
  // 待ちが無い時の、入力欄の下端から画面の下端まで。
  const usual = new Map<number, number>();
  for (const height of heights) {
    browser.viewport(width, height);
    await still(run);
    usual.set(height, browser.eval<number>(`Math.round(innerHeight - document.querySelector('[data-testid="composer-input"]').getBoundingClientRect().bottom)`));
  }
  // 返事が流れている間に送った文は、待ちに残る。
  await reader.sendFromElsewhere("ゆっくり書いて");
  await reader.replying();
  for (let nth = 1; nth <= QUEUED; nth++) await reader.sendFromElsewhere(`待ち${nth}件目`);
  await browser.until(`待ちが ${QUEUED}件になる`, QUEUE, (queue) => queue.rows === QUEUED);

  for (const height of heights) {
    browser.viewport(width, height);
    await sleep(500);
    const size = `${width}x${height} 待ち${QUEUED}件`;
    const list = browser.eval(CENTER_OF('[data-part="queued-messages"]'))!;
    browser.mouse(list.x, list.y, 100);
    await sleep(500);
    const inside = browser.eval(QUEUE);
    run.check(`${size}: 一覧は自分の枠の中で送れる`, inside.hidden > 0 && inside.top > 0, JSON.stringify(inside));
    const places: Array<[string, () => { x: number; y: number } | null]> = [
      ["見出し", () => ({ x: Math.round(width / 2), y: 24 })],
      ["会話", () => browser.eval(WHEEL_AT)],
      ["待ちの一覧", () => list],
      ["入力欄", () => browser.eval(CENTER_OF('[data-testid="composer-input"]'))],
      ["アクティビティ", () => browser.eval(CENTER_OF('[data-part="bot-bar-scroll"]'))],
    ];
    for (const [place, find] of places) {
      const at = find();
      if (at === null) continue;
      // 1回目で端まで送り、2回目で端の先へ回し続ける。
      for (let i = 0; i < 2; i++) {
        browser.mouse(at.x, at.y, 3000);
        await sleep(500);
      }
      const after = browser.eval(QUEUE);
      run.check(`${size}: ${place}の上で回し続けても、入力欄が下端の近くに残る`, after.rows === QUEUED && Math.abs(after.below - usual.get(height)!) <= 1 && after.over <= 0 && after.y === 0, `${JSON.stringify(after)} 待ちが無い時の below ${usual.get(height)}`);
    }
    browser.screenshot(`08-queue-${width}x${height}`);
  }
  await run.settled(150_000);
}

export async function driveScroll(run: Run): Promise<void> {
  const { browser } = run;
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    browser.viewport(width, height);
    await driveLatePictures(run, width);
    const reader = new Reader(run, width);
    await openLong(reader);
    await receiveInPieces(reader);
    await growComposer(reader);
    await followOwnReply(reader);
    await stayWhileOthersWrite(reader);
    await stayWhileComposerGrows(reader);
    await stayWhileBotsReport(reader);
    await jumpToEnd(reader);
    await openWhileBotsRun(reader);
    await followJobLink(reader);
    await keepPageStill(reader);
    await keepComposerWithQueue(reader);
  }
  browser.viewport(1440, 900);
  run.noErrors();
  run.offline();
}
