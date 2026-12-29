import type { LogEvent } from "../../../../../src/shared/protocol.ts";
import { CARDS, COMPOSING_ENTER, type Counts, COUNTS, DRAFT, FLOW, INPUT, ROOT } from "../lib/page.ts";
import { sleep } from "../lib/process.ts";
import { Run } from "../lib/run.ts";
import { jobStatuses, readLog, restartServer } from "../lib/server.ts";
import { probe } from "../lib/browser.ts";

const WAITING = probe<Waiting[]>(`[...document.querySelectorAll("[data-queued-message]")].map((e) => ({ id: e.dataset.queuedMessage, text: e.querySelector("span:nth-of-type(2)").textContent }))`);

const COMPOSING_ESCAPE = probe<boolean>(`(() => { const input = document.querySelector('[data-testid="composer-input"]'); input.focus(); input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true })); input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); return true; })()`);

type Waiting = { id: string; text: string };

const handedTexts = (log: LogEvent[]) => log.flatMap((event) => (event.kind === "user" ? [event.text] : []));

const waitingButton = (messageId: string, name: string) => `[data-queued-message="${messageId}"] [data-testid="${name}"]`;
const waitForQueue = ({ browser }: Run, texts: string[]) =>
  browser.until(`待ちが ${texts.join("、") || "空"} になる`, WAITING, (value) => JSON.stringify(value.map((message) => message.text)) === JSON.stringify(texts));

async function sendDuringReply(run: Run): Promise<void> {
  const { browser, state } = run;
  await run.openHome();
  await run.send("道具を使って調べて");
  const during = await run.createdId();
  await run.status("running");
  await run.sendWithEnter("追加の1通目");
  await run.sendWithEnter("追加の2通目");
  const both = browser.eval<Counts & { send: boolean }>(`({ ...${COUNTS}, send: document.querySelector('[data-testid="composer-send"]') !== null })`);
  run.check("返事の途中は、送信と停止の両方のボタンが出る", both.stop && both.send);
  browser.screenshot("01-sent-during-reply");
  await run.settled();
  const duringLog = readLog(state, during);
  run.same("途中で続けて送った2通が、順に1回ずつ渡る", handedTexts(duringLog), ["道具を使って調べて", "追加の1通目", "追加の2通目"]);
  run.check("返事の途中に渡っている", duringLog.some((event) => event.kind === "user" && event.during === true));
  const flow = browser.eval(FLOW);
  run.check(
    "渡した文が返事の間に出て、続きがその下に付き、中断の表示が無い",
    flow[0] === "道具を使って調べて" && flow[1] === "CoS" && flow.at(-1) === "CoS" && flow.indexOf("追加の1通目") > 1 && flow.indexOf("追加の2通目") > flow.indexOf("追加の1通目") && browser.eval(COUNTS).notices.length === 0,
    JSON.stringify(flow),
  );
  run.same("渡った文は待ちから消える", browser.eval(WAITING), []);
  browser.screenshot("02-during-done");
  await run.openConversation(during);
  run.same("読み直しても、同じ並びになる", browser.eval(FLOW), flow);
}

async function runThree(run: Run): Promise<string> {
  const { browser } = run;
  const id = await run.startConversation("3体に頼む");
  await browser.until("同じ bot 3体が別々のカードで動く", CARDS, (value) => value.length === 3 && value.every((card) => card.bot === "char-counter" && card.status === "running" && card.steps > 0), 30_000);
  run.check("同じ bot 3体が別々のカードで動く", true);
  await run.status("done");
  return id;
}

async function editQueue(run: Run, id: string): Promise<Waiting> {
  const { browser } = run;
  await run.sendWithEnter("ゆっくり書いて");
  await run.status("running");
  for (const text of ["待ちA", "待ちB", "待ちC"]) await run.sendWithEnter(text);
  const before = await waitForQueue(run, ["待ちA", "待ちB", "待ちC"]);
  browser.screenshot("03-waiting");
  await run.openConversation(id);
  run.same("途中で読み直しても、待ちが同じ ID で残る", await waitForQueue(run, ["待ちA", "待ちB", "待ちC"]), before);

  browser.fill(INPUT, "書きかけ");
  browser.click(waitingButton(before[1]!.id, "edit-queued"));
  await waitForQueue(run, ["待ちA", "待ちC"]);
  run.same("待ちを入力欄に戻すと、書きかけも残る", await browser.until("入力欄に戻る", DRAFT, (value) => value.includes("待ちB")), "待ちB\n書きかけ");
  browser.screenshot("04-edit-queued");
  browser.eval(COMPOSING_ENTER);
  browser.eval(COMPOSING_ESCAPE);
  await sleep(600);
  run.same(
    "変換中の Enter では送らず、変換中の Esc では止めない",
    [browser.eval(DRAFT), browser.eval(ROOT)?.status, (browser.eval(WAITING)).length],
    ["待ちB\n書きかけ", "running", 2],
  );
  browser.click(waitingButton(before[0]!.id, "cancel-queued"));
  await waitForQueue(run, ["待ちC"]);
  run.same("取り消しだけなら、入力欄は変わらない", browser.eval(DRAFT), "待ちB\n書きかけ");
  return before[2]!;
}

async function loseCancelRace(run: Run, id: string, last: Waiting): Promise<void> {
  const { browser } = run;
  const cancelPath = `/api/conversations/${id}/messages/${last.id}/cancel`;
  browser.answerRequests(cancelPath, { canceled: false });
  try {
    browser.click(waitingButton(last.id, "edit-queued"));
    await browser.untilTrue("間に合わなかったと出る", `document.querySelector('[data-part="send-error"]') !== null`);
    run.same("取り消しが間に合わなければ、入力欄に戻さず、そう出す", browser.eval(DRAFT), "待ちB\n書きかけ");
    browser.screenshot("05-too-late");
  } finally {
    browser.restoreRequests();
  }
}

async function escapeReply(run: Run, id: string): Promise<void> {
  const { browser, state } = run;
  browser.focus(INPUT);
  browser.press("Escape");
  await waitForQueue(run, []);
  const afterStop = readLog(state, id);
  const stoppedAt = afterStop.findIndex((event) => event.kind === "run_finished" && event.status === "aborted");
  run.check(
    "Esc で返事だけが止まり、待ちが次の返事に進む",
    stoppedAt > 0 && afterStop.findIndex((event) => event.kind === "user" && event.text === "待ちC") > stoppedAt,
  );
  run.same("Esc の後も bot は3体とも動いている", browser.eval(ROOT)?.runningJobs, 3);
  browser.screenshot("06-escaped");
  run.same("取り消した文は渡らず、残した文は1回だけ渡る", handedTexts(readLog(state, id)), ["3体に頼む", "ゆっくり書いて", "待ちC"]);
  browser.fill(INPUT, "");
}

async function stopOne(run: Run, id: string): Promise<void> {
  const { browser, state } = run;
  const [target] = browser.eval(CARDS);
  browser.click(`[data-job-id="${target!.id}"] [data-testid="stop-job"]`);
  await browser.until("1体だけ止まる", CARDS, (value) => value.find((card) => card.id === target!.id)?.status === "aborted");
  run.same("1体を止めても、残りは動き続ける", browser.eval(CARDS).map((card) => card.status), ["aborted", "running", "running"]);
  browser.screenshot("07-one-stopped");
  await run.settled(150_000);
  const finished = readLog(state, id);
  run.same("残りの2体は最後まで終わる", [...jobStatuses(finished).values()].sort(), ["aborted", "done", "done"]);
  const lastJob = finished.findLastIndex((event) => event.kind === "job_finished");
  run.check(
    "bot が終わると、話しかけなくても CoS の返事が始まる",
    finished.slice(lastJob).some((event) => event.kind === "notices") && finished.at(-1)?.kind === "run_finished" && handedTexts(finished).length === 3,
  );
  browser.screenshot("08-woken");
}

async function tellFinished(run: Run, id: string): Promise<void> {
  const { browser, state } = run;
  await run.send("bot に伝えて");
  await browser.until("終わった bot が動き出す", CARDS, (value) => value.some((card) => card.status === "running"));
  const resumed = readLog(state, id).findLast((event) => event.kind === "job_message");
  await run.settled();
  const told = resumed?.kind === "job_message" ? resumed.jobId : "";
  run.check("終わった bot に追加の指示を送ると、同じカードが実行中に戻り、もう一度終わる", readLog(state, id).some((event) => event.kind === "job_resumed" && event.jobId === told) && browser.eval(CARDS).length === 3 && browser.eval(CARDS).find((card) => card.id === told)?.status === "done", told);
  run.openCards();
  browser.click(`[data-job-id="${told}"] [data-part="transcript"] > summary`);
  run.same("追加の指示が、カードの会話の中に出る", browser.eval<number>(`document.querySelectorAll('[data-job-id="${told}"] [data-part="job-message"]').length`), 1);
  browser.eval<null>(`(document.querySelector('[data-part="job-message"]').scrollIntoView({ block: "center" }), null)`);
  await sleep(400);
  browser.screenshot("09-job-message");
}

async function stopNested(run: Run): Promise<void> {
  const { browser, state } = run;
  const managed = await run.startConversation("マネージャーに頼む");
  await browser.until("ワーカーが2体とも動く", CARDS, (value) => value.length === 3 && value.every((card) => card.status === "running"), 30_000);
  browser.click('[data-job-id] [data-bot-id="count-worker"] [data-testid="stop-job"]');
  await browser.until<LogEvent["kind"][]>("ワーカーが1体だけ止まる", `[...document.querySelectorAll('[data-testid="stop-job"]')].map((e) => e.closest("[data-job-id]").dataset.botId)`, (value) => JSON.stringify(value) === JSON.stringify(["counter-manager", "reverse-worker"]));
  run.check("入れ子のワーカーも、カードから1体だけ止められる", true);
  browser.click('[data-testid="stop-all"]');
  await browser.until("全部止まる", ROOT, (root) => root?.runningJobs === 0);
  await run.settled();
  run.same("全部止めると、動いている bot がいなくなり、操作も消える", browser.eval<number>(`document.querySelectorAll('[data-testid="stop-all"], [data-testid="stop-job"]').length`), 0);
  run.check("止めた bot の知らせで、CoS は起きない", !readLog(state, managed).some((event) => event.kind === "notices" && event.during === undefined));
  browser.screenshot("10-all-stopped");
}

async function restartMidway(run: Run): Promise<void> {
  const { browser, state } = run;
  const restarted = await run.startConversation("3体に頼む");
  await browser.until("3体が動く", ROOT, (root) => root?.runningJobs === 3 && root.status === "done", 30_000);
  await run.sendWithEnter("ゆっくり書いて");
  await run.status("running");
  await run.sendWithEnter("立て直しをまたぐ文");
  await waitForQueue(run, ["立て直しをまたぐ文"]);
  await restartServer(state);
  await browser.until("待ちの文が渡る", FLOW, (value) => value.includes("立て直しをまたぐ文"), 30_000);
  await run.settled();
  const acrossRestart = readLog(state, restarted);
  run.same("サーバーを立て直しても、待ちの文が1回だけ渡る", handedTexts(acrossRestart), ["3体に頼む", "ゆっくり書いて", "立て直しをまたぐ文"]);
  run.same("立て直しで止まった bot は、中断のカードになる", browser.eval(CARDS).map((card) => card.status), ["aborted", "aborted", "aborted"]);
  const acrossFlow = browser.eval(FLOW);
  await run.openConversation(restarted);
  run.same("読み直しても、立て直しの前後が同じ並びになる", browser.eval(FLOW), acrossFlow);
  browser.screenshot("11-restarted");
}

export async function drivePipeline(run: Run): Promise<void> {
  await sendDuringReply(run);
  const id = await runThree(run);
  const last = await editQueue(run, id);
  await loseCancelRace(run, id, last);
  await escapeReply(run, id);
  await stopOne(run, id);
  await tellFinished(run, id);
  await stopNested(run);
  await restartMidway(run);
  run.noErrors();
  run.offline();
}
