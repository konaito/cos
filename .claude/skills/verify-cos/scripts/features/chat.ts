import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AttentionState } from "../../../../../src/shared/attention.ts";
import type { ConversationSummary, ModelSettings } from "../../../../../src/shared/protocol.ts";
import { DRAFT_TTL_MS } from "../../../../../src/web/model/drafts.ts";
import { openImages } from "../lib/images.ts";
import { COMPOSER_READY, COMPOSING_ENTER, type Connection, CONNECTION, CONVERSATION_LINKS, COUNTS, DRAFT, INPUT, LAST_COS_LENGTH, NEW_CONVERSATION, PICKER, type Picker, ROOT, WATCH_STREAM } from "../lib/page.ts";
import { PROFILE, RUN_DIR } from "../lib/place.ts";
import { sleep } from "../lib/process.ts";
import { Run } from "../lib/run.ts";
import { writeSeed } from "../seed.ts";
import { api, readLog } from "../lib/server.ts";
import { probe } from "../lib/browser.ts";

async function driveImages(run: Run): Promise<void> {
  const { browser } = run;
  const shown = await openImages(run, run.state);
  run.check("過去の返事のパスが画像になり、置き場の外は文字のまま", shown.every((image) => image.width > 0), JSON.stringify(shown));
  browser.screenshot("09-images");
  browser.click('[data-part="local-image"]:last-of-type > button');
  const DIALOG = probe<Open>(`(() => { const dialog = document.querySelector("dialog[open]"); if (!dialog) return null; const box = dialog.getBoundingClientRect(); return { inside: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight, width: Math.round(dialog.querySelector("img").getBoundingClientRect().width) }; })()`);
  type Open = { inside: boolean; width: number } | null;
  const fitted = await browser.until("大きく表示する", DIALOG, (value) => value !== null);
  browser.click("dialog[open] button[data-actual]");
  const actual = await browser.until("原寸にする", DIALOG, (value) => value !== null && value.width === 1600);
  run.check("押すと大きく出て、もう1回押すと原寸になる", fitted!.inside && actual!.inside && fitted!.width < 1600, JSON.stringify({ fitted, actual }));
  browser.screenshot("10-image-zoomed");
  browser.press("Escape");
  await browser.until("Esc で閉じる", DIALOG, (value) => value === null);
  run.check("Esc で閉じる", true);

  const size = browser.size();
  browser.viewport(375, 740);
  browser.dark(true);
  await sleep(600);
  const narrow = browser.eval<{ overflow: number; inside: boolean }>(`({ overflow: document.documentElement.scrollWidth - innerWidth, inside: [...document.querySelectorAll('[data-part="local-image"] > button')].every((e) => { const box = e.getBoundingClientRect(); return box.left >= 0 && box.right <= innerWidth && box.width > 0; }) })`);
  run.same("狭い画面とダークテーマで、画像がはみ出さない", narrow, { overflow: 0, inside: true });
  browser.screenshot("11-images-narrow-dark");
  browser.dark(false);
  browser.viewport(...size);
}

async function openFirst(run: Run): Promise<ConversationSummary[]> {
  const { browser, state } = run;
  browser.open("/");
  await browser.until("最初の画面が新しい会話で開く", ROOT, (root) => root?.id === "" && root.loaded === "true");
  await browser.untilTrue("最初の画面の入力欄", COMPOSER_READY);
  run.check("開いてすぐ入力欄にカーソルがある", true);
  await browser.until("会話の一覧", CONVERSATION_LINKS, (count) => count > 0);
  const listed = await api<ConversationSummary[]>(state, "/api/conversations");
  const links = browser.eval<string[]>(`[...document.querySelectorAll("[data-conversation-link]")].map((e) => e.dataset.conversationLink)`);
  run.same("会話の一覧に API の会話が重ならずに全部出る", [...links].sort(), listed.map((conversation) => conversation.id).sort());
  const marked = new Set((await api<AttentionState>(state, "/api/attention")).items.map((item) => item.conversationId));
  const ids = listed.map((conversation) => conversation.id);
  const expected = [...ids.filter((id) => marked.has(id)), ...ids.filter((id) => !marked.has(id))];
  const GROUPED = probe<{ links: string[]; attention: number; first: string | null }>(`(() => { const rows = [...document.querySelectorAll('[data-thread-group], [data-conversation-link]')]; const head = rows.findIndex((e) => e.dataset.threadGroup === "attention"); const next = rows.findIndex((e, index) => index > head && e.dataset.threadGroup); return { links: rows.flatMap((e) => e.dataset.conversationLink ? [e.dataset.conversationLink] : []), attention: head < 0 ? 0 : (next < 0 ? rows.length : next) - head - 1, first: rows.find((e) => e.dataset.threadGroup)?.dataset.threadGroup ?? null }; })()`);
  await browser.until("印のある会話が要確認に上がる", GROUPED, (value) => JSON.stringify(value.links) === JSON.stringify(expected)).catch(() => {});
  run.same("印のある会話は要確認に、残りは日付の見出しに、どちらも API の順で出る", browser.eval(GROUPED), { links: expected, attention: marked.size, first: marked.size > 0 ? "attention" : "today" });
  return listed;
}

async function openInARow(run: Run, listed: ConversationSummary[]): Promise<void> {
  const { browser } = run;
  for (const { id: past } of listed.slice(0, 8)) await run.openConversation(past);
  run.check("会話のページを8回続けて開いても、読み込みが止まらない", true);
  browser.eval<null>("(history.back(), null)");
  const previous = listed.slice(0, 8).at(-2)!.id;
  await browser.until<Connection & { id: string | null }>(
    "戻る操作で前の会話につながる",
    `({ ...${CONNECTION}, id: document.querySelector("[data-conversation-id]")?.dataset.conversationId ?? null })`,
    (value) => value.id === previous && value.state === "open" && !value.notice,
  );
  run.check("戻る操作で開いた前の会話も、サーバーにつながる", true);
}

async function startNew(run: Run, listed: ConversationSummary[]): Promise<void> {
  const { browser, state } = run;
  await run.openConversation(listed[0]!.id);
  run.same("一覧から過去の会話が開く", browser.eval(ROOT)?.id, listed[0]!.id);
  await run.newConversation();
  run.same("新しい会話が idle で開く", browser.eval<string>("location.pathname"), "/");
  run.same("送信の前は、空の会話を作らない", (await api<ConversationSummary[]>(state, "/api/conversations")).length, listed.length);
  browser.screenshot("01-new");

  browser.fill(INPUT, "へんかん");
  browser.eval(COMPOSING_ENTER);
  await sleep(600);
  const composing = browser.eval<{ users: number; value: string }>(
    `({ users: document.querySelectorAll('[data-role="user"]').length, value: document.querySelector('[data-testid="composer-input"]').value })`,
  );
  run.same("変換中の Enter では送信されない", composing, { users: 0, value: "へんかん" });
  browser.fill(INPUT, "");
}

async function sendAndRead(run: Run): Promise<string> {
  const { browser, state } = run;
  browser.eval(WATCH_STREAM);
  await run.sendWithEnter("ありがとう");
  const id = await run.createdId();
  run.check("送信すると会話がサーバーに出来る", (await api<ConversationSummary[]>(state, "/api/conversations")).some((conversation) => conversation.id === id), id);
  run.same("URL が会話のものになる", browser.eval<string>("location.pathname"), `/c/${id}`);
  await run.status("done");
  const lengths = browser.eval<number[]>("window.__cosLengths");
  const growing = lengths.every((length, index) => index === 0 || length > lengths[index - 1]!);
  run.check("CoS の文が流れてくる途中も出る", lengths.length >= 3 && growing, `動いている間の文字数 ${lengths.join(" → ")}`);
  const counts = browser.eval(COUNTS);
  run.same("発言が1往復ぶん出る", { users: counts.users, cos: counts.cos, stop: counts.stop }, { users: 1, cos: 1, stop: false });
  const log = readLog(state, id);
  run.same("記録に1通ぶんが残る", log.map((event) => event.kind), ["user_queued", "user", "run_started", "text", "run_finished"]);
  const startedRun = log.find((event) => event.kind === "run_started");
  run.same("答えたのは偽の claude", startedRun?.kind === "run_started" ? startedRun.profile : undefined, PROFILE);
  browser.screenshot("02-replied");
  return id;
}

async function stopReply(run: Run, id: string): Promise<void> {
  const { browser, state } = run;
  await run.send("ゆっくり書いて");
  await browser.until("止めるボタン", COUNTS, (value) => value.stop);
  await browser.until("流れ始める", LAST_COS_LENGTH, (value) => value.length > 0);
  browser.screenshot("03-streaming");
  browser.click('[data-testid="stop"]');
  await run.status("aborted");
  const stopped = browser.eval(COUNTS);
  run.check(
    "止めると aborted になり、止めるボタンが消える",
    !stopped.stop && stopped.notices.some((notice) => notice.status === "aborted" && notice.interrupted === ""),
    JSON.stringify(stopped.notices),
  );
  const after = await api<ConversationSummary>(state, `/api/conversations/${id}`);
  run.same("サーバーでも止まっている", { running: after.running, lastStatus: after.lastStatus }, { running: false, lastStatus: "aborted" });
  browser.screenshot("04-stopped");
}

export async function driveChat(run: Run): Promise<void> {
  const listed = await openFirst(run);
  await openInARow(run, listed);
  await startNew(run, listed);
  const id = await sendAndRead(run);
  await stopReply(run, id);
  await driveModelPicker(run);
  await driveDrafts(run);
  await driveImages(run);
  await driveBotNames(run);
  await driveTitle(run);
  run.noErrors();
  run.offline();
}

const BOT_NAMES_ID = "c-seed-bot-names";
type BotNames = { marked: string[]; shown: string[]; overflow: number; underline: string };
const BOT_NAMES = probe<BotNames>(`(() => { const names = [...document.querySelectorAll('[data-part="bot-name"]')]; const shown = [...document.querySelectorAll('[data-part="bot-role"][data-open]')].filter((e) => { const box = e.getBoundingClientRect(); return box.width > 0 && box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight; }).map((e) => e.textContent); return { marked: names.map((e) => e.dataset.bot), shown, overflow: document.documentElement.scrollWidth - innerWidth, underline: names[0] ? getComputedStyle(names[0]).textDecorationStyle : "" }; })()`);

// 返事の中の bot の名前に点線の下線が付き、ホバー、キーボード、タップで役割が出る。
async function driveBotNames(run: Run): Promise<void> {
  const { browser, state } = run;
  const at = new Date().toISOString();
  const text = "reverser に頼み、note-writer の結果も待っています。`reverser` と /tmp/reverser と no-description と other-bot と work in progress はそのままです。";
  writeSeed(state.home, {
    id: BOT_NAMES_ID,
    title: "bot の名前",
    lastStatus: "done",
    events: [
      { kind: "user", text: "reverser に頼んで", seq: 1, at },
      { kind: "text", text, seq: 2, at },
      { kind: "run_finished", status: "done", durationMs: 1, seq: 3, at },
    ],
  });
  await run.openConversation(BOT_NAMES_ID);
  const marked = await browser.until("bot の名前", BOT_NAMES, (value) => value.marked.length === 2);
  run.same("返事の中の bot の名前にだけ付き、後から足した bot にも付く", marked!.marked, ["reverser", "note-writer"]);
  run.check("名前に点線の下線がある", marked!.underline === "dotted", JSON.stringify(marked));

  const reverser = '[data-part="bot-name"][data-bot="reverser"]';
  const role = "渡された文字列を逆順にして返す。";
  const shows = (what: string, expected: string[]) => browser.until(what, BOT_NAMES, (value) => JSON.stringify(value.shown) === JSON.stringify(expected));
  browser.hover(reverser);
  await shows("ホバーで役割", [role]);
  run.check("ホバーすると、定義の最初の1文が出る", true);
  browser.screenshot("13-bot-role");
  browser.hover(INPUT);
  await shows("ホバーを外す", []);

  browser.focus(INPUT);
  for (let i = 0; i < 40 && browser.eval<string>(`document.activeElement?.dataset.bot ?? ""`) !== "reverser"; i++) browser.press("Shift+Tab");
  await shows("キーボードのフォーカスで役割", [role]);
  run.check("キーボードのフォーカスでも役割が出る", true);
  browser.press("Escape");
  await shows("Esc で閉じる", []);

  const size = browser.size();
  browser.viewport(375, 740);
  browser.dark(true);
  await sleep(600);
  // ホバーの無い画面のタップは、click だけが届く。
  browser.eval(`(document.querySelector('${reverser}').click(), true)`);
  const narrow = await shows("タップで役割", [role]);
  run.check("狭い画面とダークテーマで、押すと役割が画面の中に出る", narrow!.overflow === 0 && narrow!.underline === "dotted", JSON.stringify(narrow));
  await sleep(600);
  browser.screenshot("14-bot-role-narrow-dark");
  browser.click('[data-part="page-title"]');
  await shows("ほかの所を押して閉じる", []);
  run.check("ほかの所を押すと閉じる", true);
  browser.dark(false);
  browser.viewport(...size);
  // 幅を戻すとサイドバーが作り直される。次の場面が押すボタンが出るまで待つ。
  await browser.untilTrue("広い画面のサイドバーが戻る", `(document.querySelector('${NEW_CONVERSATION}')?.getBoundingClientRect().width ?? 0) > 0`);
}

// 返事の後に別の呼び出しで作った題が、開いたままの一覧に出て、立て直さなくても API に残る。
async function driveTitle(run: Run): Promise<void> {
  const { browser, state } = run;
  await run.newConversation();
  await run.send("題の確かめをする");
  const id = await run.createdId();
  await run.status("done");
  await browser.until("一覧の題", probe<string>(`document.querySelector('[data-conversation-link="${id}"]')?.textContent ?? ""`), (text) => text.includes("偽の題"));
  run.same("返事の後に、一覧の題が変わる", (await api<ConversationSummary>(state, `/api/conversations/${id}`)).title, "偽の題");
  browser.screenshot("12-title");
}

const DRAFT_KEYS = probe<string[]>(`Object.keys(localStorage).filter((key) => key.startsWith("cos.draft:")).sort()`);
// 次の文の送信だけを遅らせて、返事が来る前に続きを書けるようにする。
const SLOW_SEND = probe<boolean>(`(() => { const original = window.fetch; window.fetch = async (input, init) => { if (init?.method === "POST" && String(input).endsWith("/messages")) { window.fetch = original; await new Promise((done) => setTimeout(done, 3000)); } return original(input, init); }; return true; })()`);

async function driveDrafts(run: Run): Promise<void> {
  const { browser } = run;
  const shows = async (step: string, id: string, expected: string) => {
    await browser.until(`${step}の画面`, ROOT, (root) => root?.id === id && root.loaded === "true");
    await sleep(300);
    run.same(step, browser.eval(DRAFT), expected);
  };
  const go = (id: string) => browser.click(`[data-conversation-link="${id}"]`);
  const [first, second] = ["c-seed-plain", "c-seed-two-bots"];

  await run.newConversation();
  browser.fill(INPUT, "最初の画面の書きかけ");
  go(first);
  await shows("新しい会話の下書きは、別の会話に出ない", first, "");
  browser.fill(INPUT, "1つ目の書きかけ");
  go(second);
  await shows("1つ目の下書きは、2つ目に出ない", second, "");
  browser.fill(INPUT, "2つ目の書きかけ");
  go(first);
  await shows("会話に戻ると、下書きが残っている", first, "1つ目の書きかけ");
  browser.screenshot("07-draft-back");
  browser.click(NEW_CONVERSATION);
  await shows("最初の画面に戻ると、下書きが残っている", "", "最初の画面の書きかけ");
  browser.screenshot("08-draft-home");
  browser.open(`/c/${second}`);
  await shows("読み込み直しても、下書きが残っている", second, "2つ目の書きかけ");

  browser.eval<null>(`(localStorage.setItem("cos.draft:${second}", JSON.stringify({ text: "古い書きかけ", savedAt: Date.now() - ${DRAFT_TTL_MS} })), null)`);
  browser.open(`/c/${second}`);
  await shows("期限の切れた下書きは出ない", second, "");
  run.check("期限の切れた下書きは、保存領域から消える", !browser.eval(DRAFT_KEYS).includes(`cos.draft:${second}`));

  browser.click(NEW_CONVERSATION);
  await shows("送る前の最初の画面", "", "最初の画面の書きかけ");
  browser.eval(SLOW_SEND);
  await run.sendWithEnter("下書きの確かめ");
  await sleep(300);
  browser.fill(INPUT, "送った後の続き");
  const created = await run.createdId();
  await shows("送った後の書きかけは、出来た会話へ移る", created, "送った後の続き");
  browser.click(NEW_CONVERSATION);
  await shows("送った文も続きも、最初の画面に残らない", "", "");
  go(created);
  await shows("出来た会話に戻ると、続きが残っている", created, "送った後の続き");
  await run.status("done");
  await run.sendWithEnter("続きを送る");
  await run.status("done");
  go(first);
  await shows("ほかの会話の下書きは変わらない", first, "1つ目の書きかけ");
  go(created);
  await shows("送った下書きは、戻っても出ない", created, "");

  go(first);
  await shows("片付けの前", first, "1つ目の書きかけ");
  run.clearInput();
  run.same("キーで消して空にすると、下書きが残らない", browser.eval(DRAFT_KEYS), []);
}

async function driveModelPicker(run: Run): Promise<void> {
  const { browser, state } = run;
  const chosen = async () => (await api<ModelSettings>(state, "/api/models")).choice;
  const picker = (what: string, accept: (value: NonNullable<Picker>) => boolean) => browser.until<Picker>(what, PICKER, (value) => value !== null && accept(value));
  await run.newConversation();
  const first = await picker("モデルの選択が出る", () => true);
  run.same("別名のモデルが選べて、何も選んでいない", [first!.models, first!.model, first!.effort], [["", "opus", "sonnet", "haiku"], "", ""]);

  run.same("既定は cam で、agy、grok は選べない", [first!.provider, first!.unavailable], ["cam", ["agy", "grok"]]);

  browser.select('[data-testid="model-select"]', "haiku");
  await picker("effort の無いモデル", (value) => value.effort === null);
  run.check("effort に対応しないモデルでは、effort を出さない", true);
  browser.select('[data-testid="model-select"]', "opus");
  await picker("effort が戻る", (value) => value.effort !== null);
  browser.select('[data-testid="effort-select"]', "high");
  await sleep(600);
  run.same("選んだ値がサーバーに残る", await chosen(), { model: "opus", effort: "high" });

  browser.open("/");
  const reloaded = await picker("読み込み直した後", (value) => value.model === "opus");
  run.same("読み込み直しても同じ", [reloaded!.model, reloaded!.effort], ["opus", "high"]);
  await run.send("こんにちは");
  await run.createdId();
  await run.status("done");
  const argv = readFileSync(join(RUN_DIR, "fake-claude.log"), "utf8").split("\n").filter((line) => line.includes(" cos argv ") && line.includes("--agent")).at(-1) ?? "";
  run.check("CoS の起動に、選んだモデルと effort が渡る", argv.includes('"--model=opus"') && argv.includes('"--effort=high"'), argv.slice(0, 300));
  browser.screenshot("05-model");

  const size = browser.size();
  browser.viewport(375, 740);
  browser.dark(true);
  await sleep(600);
  const narrow = browser.eval<{ overflow: number; inside: boolean; cut: string[] }>(`({ overflow: document.documentElement.scrollWidth - innerWidth, inside: ["model-select", "effort-select", "composer-send"].every((id) => { const box = document.querySelector('[data-testid="' + id + '"]').getBoundingClientRect(); return box.left >= 0 && box.right <= innerWidth && box.width > 0; }), cut: ["model-select", "effort-select"].filter((id) => { const select = document.querySelector('[data-testid="' + id + '"]'); return select.clientWidth < 60; }) })`);
  run.same("狭い画面とダークテーマで、はみ出さない", narrow, { overflow: 0, inside: true, cut: [] });
  browser.screenshot("06-model-narrow-dark");
  browser.dark(false);
  browser.viewport(...size);

  browser.select('[data-testid="model-select"]', "");
  await picker("既定に戻す", (value) => value.model === "");
  browser.select('[data-testid="effort-select"]', "");
  await sleep(600);
  run.same("既定に戻せる", await chosen(), {});

  const control = join(state.home, "model-choice.json");
  try {
    writeFileSync(control, JSON.stringify({ provider: "grok" }));
    browser.open("/");
    await picker("選べないプロバイダーの控え", (value) => value.blocked && value.provider === "grok");
    const launched = () => readFileSync(join(RUN_DIR, "fake-claude.log"), "utf8").split("\n").filter((line) => line.includes(" cos argv ") && line.includes("--agent")).length;
    const before = launched();
    await run.newConversation();
    await run.send("こんにちは");
    await run.createdId();
    await run.status("error");
    run.same("選べないプロバイダーでは、cam で代わりに動かさない", launched(), before);
    browser.screenshot("05b-provider-blocked");
    browser.select('[data-testid="provider-select"]', "cam");
    await picker("cam に戻す", (value) => !value.blocked && value.model === "");
    await sleep(600);
    run.same("cam に戻せる", await chosen(), {});
  } finally {
    rmSync(control, { force: true });
  }
}
