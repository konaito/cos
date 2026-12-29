import type { ConversationSummary } from "../../../../../src/shared/protocol.ts";
import { BAR, BAR_LAYOUT, CARDS, CARDS_IN_CHAT, COUNTS, FOCUSED, LAST_COS_LENGTH, ROOT, type Root, TOGGLE_BAR } from "../lib/page.ts";
import { sleep } from "../lib/process.ts";
import { Run } from "../lib/run.ts";
import { api, jobStatuses, readLog } from "../lib/server.ts";
import { probe } from "../lib/browser.ts";
import { driveCommandLine } from "./command-line.ts";

async function showRecorded(run: Run): Promise<void> {
  const { browser, state } = run;
  const seed = "c-seed-two-bots";
  await run.openConversation(seed);
  const log = readLog(state, seed);
  const started = log.filter((event) => event.kind === "job_started");
  run.same("会話の中に稼働のカードは無い", browser.eval(CARDS_IN_CHAT), 0);
  run.same("終わった会話では、アクティビティは閉じていて開くボタンがある", browser.eval(BAR), { count: 0, expanded: "false", open: false, bots: {} });
  run.openActivity();
  run.same("開くと出る", browser.eval(BAR).open, true);
  run.same("終わった仕事だけなら、新しい仕事が上に並ぶ", browser.eval<string[]>(`[...document.querySelectorAll('[data-part="job-list"] > [data-job-id]')].map((e) => e.dataset.jobId)`), started.map((event) => event.jobId).reverse());
  run.same("終わったカードは閉じて短くまとまる", browser.eval<string[][]>(`[...document.querySelectorAll("[data-job-id]")].map((e) => [...e.querySelectorAll("[data-part]")].map((p) => p.dataset.part))`), started.map(() => []));
  run.openCards();
  const cards = browser.eval(CARDS);
  const recorded = jobStatuses(log);
  run.same(
    "job_started ごとに1枚のカード",
    cards.map((card) => [card.id, card.bot, card.status]),
    started.map((event) => [event.jobId, event.botId, recorded.get(event.jobId)]),
  );
  run.check(
    "カードに依頼文、bot の会話、報告がある",
    cards.every((card) => JSON.stringify(card.parts) === JSON.stringify(["prompt", "transcript", "reply"])),
    JSON.stringify(cards.map((card) => card.parts)),
  );
  run.same(
    "道具の呼び出しの数が記録と同じ",
    cards.map((card) => card.tools),
    started.map((job) => log.filter((event) => event.kind === "tool_call" && event.jobId === job.jobId).length),
  );
  const first = started[0]!;
  browser.click(`[data-job-id="${first.jobId}"] [data-part="prompt"] > summary`);
  const prompt = browser.eval<string>(`document.querySelector('[data-job-id="${first.jobId}"] [data-part="prompt"] pre').textContent`);
  run.same("開いた依頼文が、渡した全文と同じ", prompt, first.prompt);
  browser.click(`[data-job-id="${first.jobId}"] [data-part="transcript"] > summary`);
  const opened = browser.eval<{ transcript: boolean; reply: number }>(
    `({ transcript: document.querySelector('[data-job-id="${first.jobId}"] [data-part="transcript"]').open, reply: document.querySelector('[data-job-id="${first.jobId}"] [data-part="reply"][open] .aui-md')?.textContent.length ?? 0 })`,
  );
  run.check("bot の会話と報告が開ける", opened.transcript && opened.reply > 0, JSON.stringify(opened));
  browser.screenshot("01-record");
}

async function showRealRecord(run: Run): Promise<void> {
  const { browser, state } = run;
  const listed = await api<ConversationSummary[]>(state, "/api/conversations");
  const real = listed.find((conversation) => {
    if (conversation.id.startsWith("c-seed-")) return false;
    const events = readLog(state, conversation.id);
    if (events.some((event) => event.kind === "job_started" && event.parentJobId)) return false;
    const secondStart = events.filter((event) => event.kind === "job_started")[1];
    const firstFinish = events.find((event) => event.kind === "job_finished");
    return secondStart !== undefined && firstFinish !== undefined && secondStart.seq < firstFinish.seq;
  });
  if (real) {
    await run.openConversation(real.id);
    const realJobs = readLog(state, real.id).filter((event) => event.kind === "job_started");
    run.same(
      "本物の記録でも、同時の委譲が1枚ずつ出る",
      browser.eval(CARDS).map((card) => [card.id, card.bot]),
      realJobs.map((event) => [event.jobId, event.botId]),
    );
    browser.screenshot("02-real-record");
  } else {
    console.log("SKIP delegation / 本物の記録（同時の委譲がある会話が写しに無い）");
  }
}

async function runTwoAtOnce(run: Run): Promise<void> {
  const { browser, state } = run;
  await run.newConversation();
  await run.send("同時に2件頼む。文字数と逆順");
  const both = await browser.until(
    "2枚とも動いていて、どちらにも bot の動きが届く",
    CARDS,
    (value) => value.length === 2 && value.every((card) => card.status === "running" && card.steps > 0),
    30_000,
  );
  const id = await run.createdId();
  run.check("同時の2枚が、両方とも running のまま動く", true, JSON.stringify(both.map((card) => [card.bot, card.status, card.steps])));
  run.check("閉じたままのカードに、bot がいましていることが出る", both.every((card) => card.live > 0), JSON.stringify(both.map((card) => [card.bot, card.live])));
  const working = await browser.until("右のバーに動いている bot のカードが出る", BAR, (value) => value.open && both.every((card) => value.bots[card.bot] === 1), 5000);
  run.check("右のバーで、動いている bot が分かる", true, JSON.stringify(working));
  run.same(
    "右のバーの見出しの下は、仕事のカードの一覧だけ",
    browser.eval<string[]>(`[...document.querySelectorAll('[data-part="bot-bar-scroll"] > * > *')].map((e) => e.dataset.part)`),
    ["job-list"],
  );
  run.same("動いている間も、会話の中に稼働のカードは無い", browser.eval(CARDS_IN_CHAT), 0);
  await run.status("done");
  const beside = browser.eval<{ stop: boolean; stopAll: boolean; ready: boolean; activity: boolean; root: Root }>(
    `({ stop: document.querySelector('[data-testid="stop"]') !== null, stopAll: document.querySelector('[data-testid="stop-all"]') !== null, ready: !document.querySelector('[data-testid="composer-input"]').disabled, activity: document.querySelector('[data-part="run-activity"]') !== null, root: ${ROOT} })`,
  );
  run.same(
    "CoS の返事が終わり bot だけが動く間は、返事中の表示が無く、全部止める操作が出る",
    { ...beside, root: [beside.root?.status, beside.root?.runningJobs] },
    { stop: false, stopAll: true, ready: true, activity: false, root: ["done", 2] },
  );
  browser.screenshot("03-two-running");
  await run.settled();
  const after = await browser.until("動いている bot のカードが無くなる", BAR, (value) => value.count === 0 && Object.keys(value.bots).length === 0, 5000);
  run.check("終わっても、開いていたアクティビティは開いたまま", after.open, JSON.stringify(after));
  browser.click(TOGGLE_BAR);
  run.same("閉じられる", browser.eval(BAR).open, false);
  browser.click(TOGGLE_BAR);
  run.same("開き直せる", browser.eval(BAR).open, true);
  const finished = browser.eval(CARDS);
  const liveStatuses = jobStatuses(readLog(state, id));
  run.same(
    "終わると2枚とも done",
    finished.map((card) => [card.id, card.status, liveStatuses.get(card.id)]),
    both.map((card) => [card.id, "done", "done"]),
  );
  const woken = browser.eval(COUNTS);
  run.check("話しかけなくても、報告を受けた CoS の返事が後ろに付く", woken.users === 1 && woken.cos >= 2 && browser.eval(LAST_COS_LENGTH).length > 0, JSON.stringify([woken.users, woken.cos]));
  browser.screenshot("04-two-done");
}

async function runManager(run: Run): Promise<void> {
  const { browser } = run;
  await run.newConversation();
  await run.send("マネージャーに頼む。文字数と逆順");
  const NESTED = probe<string[][]>(`[...document.querySelectorAll("[data-job-id] [data-job-id]")].map((e) => [e.dataset.botId, e.dataset.jobStatus, e.parentElement.closest("[data-job-id]").dataset.botId])`);
  const nested = await browser.until("ワーカーが2体とも動く", NESTED, (value) => value.length === 2 && value.every(([, status]) => status === "running"), 30_000);
  run.same("動いているワーカーが、マネージャーのカードの中に出る", nested.map(([bot, , parent]) => [bot, parent]), [["count-worker", "counter-manager"], ["reverse-worker", "counter-manager"]]);
  run.same("ワーカーのカードは、マネージャーと同じ部品", browser.eval<string[]>(`[...document.querySelectorAll("[data-job-id]")].map((e) => e.dataset.slot)`), ["task-card", "task-card", "task-card"]);
  browser.screenshot("06-nested-running");
  await run.settled();
  run.same("終わると、外に出るカードはマネージャーの1枚", browser.eval<string[]>(`[...document.querySelectorAll("[data-job-id]")].map((e) => e.dataset.botId)`), ["counter-manager"]);
  run.openCards();
  browser.click('[data-bot-id="counter-manager"] > [data-slot="task-card-transcript"] > [data-part="transcript"] > summary');
  run.same("開くと、bot の会話の中にワーカーのカードがある", browser.eval(NESTED), [["count-worker", "done", "counter-manager"], ["reverse-worker", "done", "counter-manager"]]);
  browser.screenshot("07-nested-done");
}

async function followJobLink(run: Run): Promise<void> {
  const { browser, state } = run;
  const managed = browser.eval(ROOT)!.id;
  const worker = readLog(state, managed).find((event) => event.kind === "job_started" && event.botId === "reverse-worker");
  if (worker?.kind !== "job_started") throw new Error("ワーカーの記録が無い");
  browser.open("/");
  browser.open(`/c/${managed}#job-${worker.jobId}`);
  const deep = await browser.until("終わったワーカーへのリンク", FOCUSED(worker.jobId), (value) => value.focused && value.visible, 10_000);
  run.check("#job- のリンクで、アクティビティが開き、閉じた親の中の仕事まで見える", browser.eval(BAR).open, JSON.stringify(deep));
  browser.screenshot("08-linked");

  const size = browser.size();
  browser.viewport(390, 700, 2);
  await sleep(400);
  const layout = browser.eval(BAR_LAYOUT);
  run.check("幅390pxでカードを開いても、画面に収まり入力欄を塞がない", layout.inside && layout.clearOfComposer && layout.overflow <= 0, JSON.stringify(layout));
  const spill = browser.eval<number>(`(() => { const scroll = document.querySelector('[data-part="bot-bar-scroll"]'); return scroll.scrollWidth - scroll.clientWidth; })()`);
  run.check("カードが横にはみ出さない", spill <= 0, String(spill));
  browser.screenshot("09-linked-narrow");
  browser.click(TOGGLE_BAR);
  run.same("リンクで開いた後も閉じられる", browser.eval(BAR).open, false);
  browser.viewport(...size);
  // 幅を戻すと左のサイドバーが動くので、落ち着いてから次を打つ。
  await sleep(600);
}

async function showRefusedAndFailed(run: Run): Promise<void> {
  const { browser } = run;
  await run.send("bot が止められる依頼");
  await browser.until<number>("止められた呼び出し", `document.querySelectorAll('[data-tool-name="mcp__cos__start_bot"][data-tool-state="error"]').length`, (count) => count === 1, 30_000);
  await run.settled();
  run.check("立てるのを止められた bot は、カードにならず、失敗した操作として出る", true);

  await run.send("失敗する bot に頼む");
  await browser.until("失敗したカード", CARDS, (value) => value.some((card) => card.status === "error"), 30_000);
  await run.settled();
  const failed = browser.eval<{ open: boolean; length: number }>(
    `(() => { const reply = document.querySelector('[data-job-status="error"] [data-part="reply"]'); return { open: reply?.open === true, length: reply?.querySelector(".aui-md")?.textContent.length ?? 0 }; })()`,
  );
  run.check("失敗した委譲は error で、返ってきたものが開いて見える", failed.open && failed.length > 0, JSON.stringify(failed));
  browser.screenshot("05-failed");
}

const TOP_ORDER = probe<string[][]>(`[...document.querySelectorAll('[data-part="job-list"] > [data-job-id]')].map((e) => [e.dataset.jobId, e.dataset.jobStatus])`);

async function orderMixed(run: Run): Promise<void> {
  const { browser, state } = run;
  await run.newConversation();
  await run.send("長いコマンドを頼む");
  await browser.until("先の bot が動く", TOP_ORDER, (value) => value.length === 1 && value[0]![1] === "running", 30_000);
  const id = await run.createdId();
  await run.send("失敗する bot に頼む");
  const mixed = await browser.until("後の bot だけが終わる", TOP_ORDER, (value) => value.length === 2 && value.some(([, status]) => status === "error"), 20_000);
  const [older, newer] = readLog(state, id).flatMap((event) => (event.kind === "job_started" ? [event.jobId] : []));
  run.same("動いている仕事は、後から立てて終わった仕事より上", mixed, [[older, "running"], [newer, "error"]]);
  browser.screenshot("13-order-mixed");

  await run.settled(60_000);
  run.same("終わると、終わった側に立てた順で並ぶ", browser.eval(TOP_ORDER), [[newer, "error"], [older, "done"]]);

  await run.send("伝えて");
  const resumed = await browser.until("追加の指示で先の bot が動き出す", TOP_ORDER, (value) => value.some(([, status]) => status === "running"), 30_000);
  run.same("動き出した仕事は、上へ戻る", resumed, [[older, "running"], [newer, "error"]]);
  browser.screenshot("14-order-resumed");
  await run.settled();
}

async function orderMixedNested(run: Run): Promise<void> {
  const { browser } = run;
  await run.newConversation();
  await run.send("マネージャーに頼む。文字数と逆順");
  await browser.until("マネージャーとワーカー2体が動く", CARDS, (value) => value.length === 3 && value.every((card) => card.status === "running"), 30_000);
  const NESTED = probe<string[][]>(`[...document.querySelectorAll('[data-part="job-list"] [data-part="transcript"] [data-job-id]')].map((e) => [e.dataset.botId, e.dataset.jobStatus, e.querySelector(':scope > [data-slot="task-card-header"] > button').getAttribute("aria-expanded")])`);
  browser.click('[data-bot-id="counter-manager"] > [data-slot="task-card-header"] > button');
  browser.click('[data-bot-id="count-worker"] > [data-slot="task-card-header"] > button');
  browser.click('[data-bot-id="count-worker"] [data-testid="stop-job"]');
  const moved = await browser.until("先に立てたワーカーだけが止まる", NESTED, (value) => value.some(([, status]) => status === "aborted"), 10_000);
  run.same("カードの中でも動いているワーカーが上で、下へ移ったカードは開いたまま", moved, [["reverse-worker", "running", "false"], ["count-worker", "aborted", "true"]]);
  browser.screenshot("15-order-nested-mixed");
  await run.settled();
}

export async function driveDelegation(run: Run): Promise<void> {
  await showRecorded(run);
  await showRealRecord(run);
  await runTwoAtOnce(run);
  await runManager(run);
  await followJobLink(run);
  await showRefusedAndFailed(run);
  await orderMixed(run);
  await orderMixedNested(run);
  await driveCommandLine(run);
  await driveNested(run);
  run.noErrors();
  run.offline();
}

// カードの入れ子。深さは、外側にあるカードの数。
const TREE = probe<Node[]>(`[...document.querySelectorAll('[data-part="job-list"] [data-job-id]')].map((e) => {
  let depth = 0;
  for (let up = e.parentElement.closest("[data-job-id]"); up; up = up.parentElement.closest("[data-job-id]")) depth++;
  const header = e.querySelector(':scope > [data-slot="task-card-header"] > button');
  const own = (selector) => [...e.querySelectorAll(selector)].filter((node) => node.closest("[data-job-id]") === e);
  return { bot: e.dataset.botId, depth, status: e.dataset.jobStatus, elapsed: /\\d+(秒|分)/.test(header.textContent), live: own('[data-part="live"] li').map((li) => li.textContent), tools: own("[data-tool-id]").map((node) => node.dataset.toolName), messages: own('[data-part="job-message"]').length, width: Math.round(e.getBoundingClientRect().width) };
})`);
type Node = { bot: string; depth: number; status: string; elapsed: boolean; live: string[]; tools: string[]; messages: number; width: number };
// 横にはみ出す所と、1行で切れた所。
const SQUEEZED = probe<{ spill: number; cut: number }>(`({ spill: (() => { const scroll = document.querySelector('[data-part="bot-bar-scroll"]'); return scroll.scrollWidth - scroll.clientWidth; })(), cut: [...document.querySelectorAll('[data-part="live"] :is(p, li, span), [data-slot="task-card-header"] > button span.block')].filter((node) => node.clientWidth > 0 && getComputedStyle(node).textOverflow === "ellipsis" && node.scrollWidth > node.clientWidth).length })`);
const FAMILY: Array<[string, number]> = [["deep-director", 0], ["deep-manager", 1], ["deep-worker", 2]];

async function driveNested(run: Run): Promise<void> {
  const { browser, state } = run;
  const size = browser.size();
  const look = async (name: string) => {
    for (const [width, height, label] of [[size[0], size[1], "wide"], [390, 700, "narrow"]] as const) {
      browser.viewport(width, height, label === "narrow" ? 2 : 1);
      await sleep(400);
      const squeezed = browser.eval(SQUEEZED);
      const layout = browser.eval(BAR_LAYOUT);
      run.check(`${name}（${label}）: はみ出さず、切れた行が無く、入力欄を塞がない`, squeezed.spill <= 0 && squeezed.cut === 0 && layout.inside && layout.clearOfComposer, JSON.stringify({ squeezed, layout }));
      browser.screenshot(`10-nested3-${name}-${label}`);
    }
    browser.viewport(...size);
    await sleep(400);
  };
  const shape = (nodes: Node[]) => nodes.map((node) => [node.bot, node.depth]);
  // 上の段から、カードと「botの会話」を開く。開いている所は押さない。
  const openFamily = () => {
    for (const [bot] of FAMILY) {
      const card = `[data-bot-id="${bot}"]`;
      if (!browser.eval<boolean>(`document.querySelector('${card} > [data-slot="task-card-header"] > button').getAttribute("aria-expanded") === "true"`)) browser.click(`${card} > [data-slot="task-card-header"] > button`);
      const transcript = `${card} > [data-slot="task-card-transcript"] > [data-part="transcript"]`;
      if (!browser.eval<boolean>(`document.querySelector('${transcript}').open`)) browser.click(`${transcript} > summary`);
    }
  };

  const id = await run.startConversation("三段で頼む");
  const closed = await browser.until(
    "3段とも実行中で、末端に操作と追加の指示が届く",
    TREE,
    (nodes) => nodes.length === 3 && nodes.every((node) => node.status === "running") && nodes[2]!.live.some((line) => line.includes("追加の指示")) && nodes[2]!.live.some((line) => line.includes("printf")),
    30_000,
  );
  run.same("実行中の畳んだカードに、親子と孫がそのまま入れ子で出る", shape(closed), FAMILY);
  run.check("どの段にも経過時間が出て、末端には直近の動きが出る", closed.every((node) => node.elapsed) && closed[2]!.live.length > 0, JSON.stringify(closed));
  run.same("入れ子が動いていても、会話の中にカードは無い", browser.eval(CARDS_IN_CHAT), 0);
  await look("running-closed");

  // 上から順に開く。開くと下の段は「botの会話」の中に出る。
  for (const bot of FAMILY.map(([name]) => name)) browser.click(`[data-bot-id="${bot}"] > [data-slot="task-card-header"] > button`);
  const opened = browser.eval(TREE);
  run.same("実行中に開いても、3段が入れ子で出る", shape(opened), FAMILY);
  run.check("末端の会話に、ファイルの作成、コマンド、追加の指示が出る", opened[2]!.tools.includes("Write") && opened[2]!.tools.includes("Bash") && opened[2]!.messages === 1, JSON.stringify(opened[2]));
  await look("running-open");

  await run.settled(150_000);
  const log = readLog(state, id);
  // 終わると「botの会話」は閉じた状態に戻る（チャットにあったときと同じ）ので、開き直す。
  openFamily();
  const done = browser.eval(TREE);
  run.same("終わった後に開くと、3段が done で出る", done.map((node) => [node.bot, node.depth, node.status]), FAMILY.map(([bot, depth]) => [bot, depth, "done"]));
  const worker = log.find((event) => event.kind === "job_started" && event.botId === "deep-worker");
  run.same("末端の操作の数が記録と同じ", done[2]!.tools.length, log.filter((event) => event.kind === "tool_call" && worker?.kind === "job_started" && event.jobId === worker.jobId).length);
  run.check("終わった後も、経過時間と追加の指示が出る", done.every((node) => node.elapsed) && done[2]!.messages === 1, JSON.stringify(done.map((node) => [node.elapsed, node.messages])));
  await look("done-open");

  await run.openConversation(id);
  run.openActivity();
  run.same("開き直した終了後の畳んだカードは、いちばん上の1枚", shape(browser.eval(TREE)), FAMILY.slice(0, 1));
  await look("done-closed");
  openFamily();
  run.same("開くと、3段が入れ子で出る", shape(browser.eval(TREE)), FAMILY);
}
