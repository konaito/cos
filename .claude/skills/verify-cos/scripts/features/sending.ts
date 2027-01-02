import { readFileSync } from "node:fs";
import { join } from "node:path";
import { probe } from "../lib/browser.ts";
import { INPUT } from "../lib/page.ts";
import { CLAUDE_DIR } from "../lib/place.ts";
import { Run } from "../lib/run.ts";
import { readLog } from "../lib/server.ts";
import { spawnSlowRoute } from "../slow-route.ts";

type SlowRoute = Awaited<ReturnType<typeof spawnSlowRoute>>;

// 会話の中と待ちの列にある、自分の文。描くたびに控えて、途中で消える、二重になる、画像が空になる、を拾う。
type Outgoing = { users: Array<{ text: string; sending: boolean; images: number; blank: number }>; rows: Array<{ text: string; sending: boolean; images: number }>; composer: { text: string; images: number }; error: string };
const SHOWN = probe<Outgoing>(`(() => ({
  users: [...document.querySelectorAll('[data-role="user"]')].map((e) => ({ text: e.querySelector(".aui-user-message-content")?.textContent ?? "", sending: e.hasAttribute("data-sending"), images: e.querySelectorAll('[data-part="user-images"] img').length, blank: [...e.querySelectorAll('[data-part="user-images"] img')].filter((img) => !img.complete || img.naturalWidth === 0).length })),
  rows: [...document.querySelectorAll("[data-queued-message]")].map((e) => ({ text: e.querySelector("span:nth-of-type(2)")?.textContent ?? "", sending: e.hasAttribute("data-sending"), images: e.querySelectorAll('[data-part="queued-images"] img').length })),
  composer: { text: document.querySelector('[data-testid="composer-input"]')?.value ?? "", images: document.querySelectorAll('[data-part="composer-images"] img').length },
  error: document.querySelector('[data-part="send-error"]')?.textContent ?? "",
}))()`);
const WATCH_SHOWN = `(() => { window.__cosFrames = []; clearInterval(window.__cosWatch); window.__cosWatch = setInterval(() => { const shown = ${SHOWN}; const last = window.__cosFrames.at(-1); if (JSON.stringify(last) !== JSON.stringify(shown)) window.__cosFrames.push(shown); }, 16); return true; })()`;
const FRAMES = probe<Outgoing[]>("window.__cosFrames");
const PASTE = (colors: string[]) => `(() => { const data = new DataTransfer(); const files = ${JSON.stringify(colors)}.map((color, i) => { const canvas = Object.assign(document.createElement("canvas"), { width: 320, height: 200 }); const context = canvas.getContext("2d"); context.fillStyle = color; context.fillRect(0, 0, 320, 200); const bytes = Uint8Array.from(atob(canvas.toDataURL("image/png").split(",")[1]), (c) => c.charCodeAt(0)); return new File([bytes], "paste-" + i + ".png", { type: "image/png" }); }); for (const file of files) data.items.add(file); document.querySelector('[data-testid="composer-input"]').dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })); return true; })()`;

const usersOf = (value: Outgoing) => value.users.map(({ text, images }) => ({ text, images }));

class Sender {
  constructor(
    readonly run: Run,
    readonly route: SlowRoute,
  ) {}

  get browser(): Run["browser"] {
    return this.run.browser;
  }

  until(what: string, accept: (value: Outgoing) => boolean, timeoutMs = 20_000): Promise<Outgoing> {
    return this.browser.until(what, SHOWN, accept, timeoutMs);
  }

  async compose(text: string, colors: string[]): Promise<void> {
    if (colors.length > 0) {
      this.browser.eval<boolean>(PASTE(colors));
      await this.until("画像が添わる", (value) => value.composer.images === colors.length);
    }
    this.browser.fill(INPUT, text);
  }

  submit(): void {
    this.browser.click('[data-testid="composer-send"]');
  }
}

// 新しい会話の最初の送信。送信と、出来た会話の読み込みの両方を遅らせる。
async function sendFirst(sender: Sender): Promise<void> {
  const { run, browser, route } = sender;
  await run.openHome();
  await route.hold(/\/messages|\/events/, 4000);
  await sender.compose("画像つきで最初の依頼", ["#c33", "#36c"]);
  browser.eval<boolean>(WATCH_SHOWN);
  sender.submit();
  const first = await sender.until("送った直後に出る", (value) => value.users.length === 1, 3000);
  run.same("新しい会話でも、送った直後に文章と画像が送信中で出る", first.users, [{ text: "画像つきで最初の依頼", sending: true, images: 2, blank: 0 }]);
  browser.screenshot("01-first-sending");
  const id = await run.createdId();
  await sender.until("通常の表示に変わる", (value) => value.users.length === 1 && !value.users[0]!.sending, 30_000);
  await run.status("done");
  const frames = browser.eval(FRAMES);
  const from = frames.findIndex((frame) => frame.users.length > 0);
  const after = frames.slice(from);
  run.check("出てから終わるまで、消えず、二重にならず、画像が空にならない", from >= 0 && after.every((frame) => frame.users.length === 1 && frame.users[0]!.images === 2 && frame.users[0]!.blank === 0), JSON.stringify(after.map((frame) => frame.users)));
  const flags = after.map((frame) => frame.users[0]?.sending);
  run.check("送信中から通常へは、1回だけ変わる", flags.filter((flag, index) => index > 0 && flag !== flags[index - 1]).length === 1, JSON.stringify(flags));
  run.same("記録に1通ぶんが残る", readLog(run.state, id).filter((event) => event.kind === "user_queued" || event.kind === "user").map((event) => event.kind), ["user_queued", "user"]);
  browser.screenshot("02-first-sent");
}

// 画像だけの文と、送信中に続けて送る文。
async function sendTwo(sender: Sender): Promise<void> {
  const { run, browser, route } = sender;
  await route.reset();
  await route.hold(/\/messages/, 3000);
  await sender.compose("", ["#2a2"]);
  browser.eval<boolean>(WATCH_SHOWN);
  sender.submit();
  await sender.until("画像だけの文が出る", (value) => value.users.length === 2, 3000);
  await sender.compose("続けて送る文", []);
  sender.submit();
  const two = await sender.until("2通目が待ちの列に出る", (value) => value.rows.length === 1, 3000);
  run.same("画像だけの文は会話の末尾に、続きは待ちの列に、どちらも送信中で出る", { users: two.users.slice(1), rows: two.rows }, { users: [{ text: "", sending: true, images: 1, blank: 0 }], rows: [{ text: "続けて送る文", sending: true, images: 0 }] });
  browser.screenshot("03-two-sending");
  const done = await sender.until("2通とも会話に出る", (value) => value.users.length === 3 && value.users.every((user) => !user.sending) && value.rows.length === 0, 30_000);
  run.same("送った順に並ぶ", usersOf(done), [{ text: "画像つきで最初の依頼", images: 2 }, { text: "", images: 1 }, { text: "続けて送る文", images: 0 }]);
  await run.status("done");
}

// 返事の途中の送信は、待ちの列で送信中から待ちに変わる。
async function sendDuringReply(sender: Sender): Promise<void> {
  const { run, browser, route } = sender;
  await route.reset();
  await sender.compose("ゆっくり書いて", []);
  sender.submit();
  await run.status("running");
  await route.hold(/\/messages/, 2500);
  await sender.compose("返事の途中の画像", ["#a3a"]);
  sender.submit();
  const during = await sender.until("送信中の行", (value) => value.rows.length === 1, 3000);
  run.same("返事の途中は、待ちの列に画像と一緒に送信中で出る", during.rows, [{ text: "返事の途中の画像（画像1枚）", sending: true, images: 1 }]);
  browser.screenshot("04-during-sending");
  const waiting = await sender.until("待ちに変わる", (value) => value.rows.length === 1 && !value.rows[0]!.sending);
  run.same("受け付けられたら、同じ行が待ちになる", waiting.rows, [{ text: "返事の途中の画像（画像1枚）", sending: false, images: 1 }]);
  browser.screenshot("05-during-waiting");
  const handed = await sender.until("会話に出る", (value) => value.rows.length === 0 && value.users.length === 5, 60_000);
  run.same("渡ったら、会話に1回だけ出る", handed.users.at(-1), { text: "返事の途中の画像", sending: false, images: 1, blank: 0 });
  await run.status("done", 60_000);
}

// 失敗。サーバーが断る場合と、通信が落ちる場合。
async function failAndResend(sender: Sender): Promise<void> {
  const { run, browser, route } = sender;
  await route.reset();
  await run.newConversation();
  await route.hold(/\/messages/, 1500);
  await route.fail(/\/messages/);
  await sender.compose("失敗する画像の依頼", ["#c80", "#08c"]);
  sender.submit();
  const trying = await sender.until("失敗の前は送信中", (value) => value.users.length === 1, 3000);
  run.check("失敗が分かるまでは送信中で出る", trying.users[0]!.sending, JSON.stringify(trying.users));
  const failed = await sender.until("失敗が出る", (value) => value.error !== "" && value.composer.images === 2, 40_000);
  run.same("薄いまま残らず、文章と画像が入力欄に戻る", { users: failed.users, rows: failed.rows, composer: failed.composer }, { users: [], rows: [], composer: { text: "失敗する画像の依頼", images: 2 } });
  run.check("失敗の理由が出る", failed.error.includes("送信できませんでした"), failed.error);
  browser.screenshot("06-failed");
  await route.reset();
  sender.submit();
  const again = await sender.until("送り直すと届く", (value) => value.users.length === 1 && !value.users[0]!.sending, 30_000);
  run.same("送り直すと1通だけ出る", usersOf(again), [{ text: "失敗する画像の依頼", images: 2 }]);
  await run.status("done");
}

// 文章だけの文も同じ扱いになる。
async function sendTextOnly(sender: Sender): Promise<void> {
  const { run, browser, route } = sender;
  await route.hold(/\/messages/, 2000);
  await sender.compose("文章だけの依頼", []);
  sender.submit();
  const plain = await sender.until("文章だけも送信中で出る", (value) => value.users.length === 2, 3000);
  run.same("文章だけの文も、送った直後に送信中で出る", plain.users.at(-1), { text: "文章だけの依頼", sending: true, images: 0, blank: 0 });
  await sender.until("通常の表示に変わる", (value) => value.users.length === 2 && !value.users[1]!.sending);
  await run.status("done");
  run.check("画面が横にはみ出さない", browser.eval<number>("document.documentElement.scrollWidth - innerWidth") <= 0);
}

const TALK_NAME = "[LINE] テスト太郎とのトーク.txt";
const TALK_LINE = "09:00\tテスト太郎\t合言葉は青いきりん\n";

type Source = { name: string; text: string; type?: string };
type Attaching = { chips: string[]; draft: string; error: string; sent: string[][]; images: number };
const ATTACHING = probe<Attaching>(`(() => ({
  chips: [...document.querySelectorAll('[data-part="composer-file"] [data-part="file-name"]')].map((e) => e.textContent),
  draft: document.querySelector('[data-testid="composer-input"]')?.value ?? "",
  error: document.querySelector('[data-part="send-error"]')?.textContent ?? "",
  sent: [...document.querySelectorAll('[data-role="user"]')].map((e) => [...e.querySelectorAll('[data-part="user-files"] [data-part="file-name"]')].map((f) => f.textContent)),
  images: document.querySelectorAll('[data-part="composer-images"] img').length,
}))()`);
const GIVE = (how: "paste" | "drop", files: Source[]) => `(() => { const data = new DataTransfer(); for (const { name, text, type } of ${JSON.stringify(files)}) data.items.add(new File([text], name, { type: type ?? "" })); const input = document.querySelector('[data-testid="composer-input"]'); input.dispatchEvent(${how === "paste" ? `new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })` : `new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true })`}); return true; })()`;

// テキストのファイルを、貼り付けとドロップで添えて送る。新しい会話と、その続き。
async function sendFiles(sender: Sender): Promise<void> {
  const { run, browser, route } = sender;
  const until = (what: string, accept: (value: Attaching) => boolean) => browser.until(what, ATTACHING, accept, 30_000);
  await route.reset();
  await run.newConversation();
  browser.fill(INPUT, "このトークを読んで");
  browser.eval<boolean>(GIVE("paste", [{ name: TALK_NAME, text: TALK_LINE.repeat(3_000), type: "text/plain" }]));
  const pasted = await until("貼ったファイルの名前が出る", (value) => value.chips.length === 1);
  run.same("貼り付けたファイルは、送る前に名前が出て、文は残る", { chips: pasted.chips, draft: pasted.draft }, { chips: [TALK_NAME], draft: "このトークを読んで" });

  browser.eval<boolean>(GIVE("drop", [{ name: "資料.zip", text: "PK" }]));
  const refused = await until("添えられない理由が出る", (value) => value.error.includes("資料.zip"));
  run.check("何なら添えられるかが出る", refused.error.includes("添えられるのは") && refused.error.includes(".txt") && refused.error.includes("PDF"), refused.error);
  run.same("文と添えたファイルは残る", { chips: refused.chips, draft: refused.draft }, { chips: [TALK_NAME], draft: "このトークを読んで" });
  browser.screenshot("07-refused");

  browser.click('[data-testid="remove-file"]');
  await until("外せる", (value) => value.chips.length === 0);
  browser.eval<boolean>(GIVE("drop", [{ name: TALK_NAME, text: TALK_LINE.repeat(3_000) }]));
  await until("落としたファイルの名前が出る", (value) => value.chips.length === 1);
  browser.screenshot("08-attached");
  sender.submit();
  const id = await run.createdId();
  await run.status("done");
  const first = await until("送った発言にファイル名が出る", (value) => value.sent.length === 1 && value.chips.length === 0);
  run.same("新しい会話の発言に、ファイル名が出る", first.sent, [[TALK_NAME]]);
  browser.screenshot("09-sent");

  browser.eval<boolean>(GIVE("paste", [{ name: "表.csv", text: "名前,数\nりんご,3\n" }, { name: "メモ.md", text: "# 見出し\n" }]));
  await until("2件の名前が出る", (value) => value.chips.length === 2);
  sender.submit();
  const second = await until("続きの発言にも出る", (value) => value.sent.length === 2);
  run.same("続きの会話では、ファイルだけでも送れる", second.sent[1], ["表.csv", "メモ.md"]);
  await run.status("done");
  browser.screenshot("10-continued");

  await route.fail(/\/messages/);
  browser.fill(INPUT, "届かない依頼");
  browser.eval<boolean>(GIVE("paste", [{ name: "失敗.txt", text: "x" }]));
  await until("添わる", (value) => value.chips.length === 1);
  sender.submit();
  const failed = await until("失敗すると戻る", (value) => value.error.includes("送信できませんでした") && value.chips.length === 1);
  run.same("送信に失敗すると、文とファイルが入力欄に戻る", { chips: failed.chips, draft: failed.draft, sent: failed.sent.length }, { chips: ["失敗.txt"], draft: "届かない依頼", sent: 2 });
  browser.screenshot("11-failed-file");
  await route.reset();

  const files = readLog(run.state, id).flatMap((event) => (event.kind === "user" ? (event.files ?? []) : []));
  run.same("記録には名前が残る", files.map((file) => file.name), [TALK_NAME, "表.csv", "メモ.md"]);
  const stored = files.map((file) => join(run.state.home, "conversations", "files", file.stored));
  run.check("中身は手元に置かれる", readFileSync(stored[0]!, "utf8") === TALK_LINE.repeat(3_000), stored[0]!);
  const heard = [...new Bun.Glob("projects/**/*.jsonl").scanSync({ cwd: CLAUDE_DIR, absolute: true })].map((path) => readFileSync(path, "utf8")).join("");
  run.check("claude に渡る文に、置いた場所が入る", stored.every((path) => heard.includes(path)), `${stored.length}件`);
  run.check("claude に渡る文に、中身は入らない", !heard.includes("青いきりん"), "本文に埋めていない");
  run.check("画面が横にはみ出さない", browser.eval<number>("document.documentElement.scrollWidth - innerWidth") <= 0);
}

export async function driveSending(direct: Run): Promise<void> {
  const route = await spawnSlowRoute({ target: direct.state.url, web: process.env.COS_VERIFY_WEB, kbps: 100_000, delayMs: 0 });
  const run = new Run({ ...direct.state, url: route.url }, "sending", direct.checks);
  const sender = new Sender(run, route);
  try {
    await sendFirst(sender);
    await sendTwo(sender);
    await sendDuringReply(sender);
    await failAndResend(sender);
    await sendTextOnly(sender);
    await sendFiles(sender);
    run.offline();
  } finally {
    await route.stop();
  }
}
