import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BotDetail, BotSummary } from "../../../../../src/shared/protocol.ts";
import { BAR, CONVERSATION_LINKS, FOCUSED, ROOT } from "../lib/page.ts";
import type { State } from "../lib/place.ts";
import { sleep } from "../lib/process.ts";
import { Run } from "../lib/run.ts";
import { api, readLog } from "../lib/server.ts";
import { probe } from "../lib/browser.ts";

// 画面の並びの期待。画面の並べ替えの関数は読まずに、ここで別に書く。
function expectedOrder(bots: BotSummary[]): BotSummary[] {
  const byName = (a: BotSummary, b: BotSummary) => a.name.localeCompare(b.name);
  const others = bots.filter((bot) => !bot.entrance);
  const used = others.filter((bot) => bot.loadable && bot.lastJobAt);
  return [
    ...bots.filter((bot) => bot.entrance).sort(byName),
    ...used.sort((a, b) => b.lastJobAt!.localeCompare(a.lastJobAt!) || byName(a, b)),
    ...others.filter((bot) => !used.includes(bot)).sort(byName),
  ];
}

const callableOrder = async (state: State) =>
  expectedOrder(await api<BotSummary[]>(state, "/api/bots"))
    .filter((bot) => bot.loadable && !bot.entrance)
    .map((bot) => bot.name);
const LIST_NAMES = probe<string[]>(`[...document.querySelectorAll('[data-bot-name][data-loadable="true"][data-entrance="false"]')].map((e) => e.dataset.botName)`);
// 画面を読み込み直さずに、使った bot が上へ移ることを見る。
async function driveBotOrderUpdate(run: Run): Promise<void> {
  const { browser, state } = run;
  browser.open("/");
  await browser.until("新しい会話の画面", ROOT, (root) => root?.id === "" && root.loaded === "true");
  const before = await callableOrder(state);
  run.same("新しい会話の画面に、bot の一覧も bot へのリンクも無い", browser.eval<number>(`document.querySelectorAll('[data-conversation-id] :is([data-part="welcome-bots"], [data-welcome-bot], a[href^="/bots"])').length`), 0);
  browser.screenshot("07-welcome");

  const sentAt = new Date().toISOString();
  await run.send("マネージャーに任せて、文字数と逆順を調べて");
  await run.createdId();
  await run.settled();
  const bots = await api<BotSummary[]>(state, "/api/bots");
  const used = ["count-worker", "counter-manager", "reverse-worker"];
  run.same("使った bot の最後の仕事が、送った後の時刻になる", bots.filter((bot) => (bot.lastJobAt ?? "") >= sentAt).map((bot) => bot.name).sort(), used);
  const after = await callableOrder(state);
  // 読み込み直すと、並びの更新を確かめられない。
  browser.navigate("/bots");
  await browser.until("一覧の並びの更新", LIST_NAMES, (names) => JSON.stringify(names) === JSON.stringify(after), 25_000);
  run.same("使った後、一覧の上に使った bot が並ぶ", browser.eval(LIST_NAMES).slice(0, used.length).sort(), used);
  run.check("並びの変化", true, `前 ${before.join(", ")} / 後 ${after.join(", ")}`);
  browser.screenshot("08-list-updated");
}

type Row = { name: string; loadable: string; entrance: string; jobs: string; memory: string; reason: number; origin: string; access: string; missing: string | null; clash: string | null; notice: string };

async function driveSidebar(run: Run): Promise<void> {
  const { browser } = run;
  const look = () =>
    browser.eval<{ bots: number; links: number; footers: number; gap: number }>(`(() => {
      const content = document.querySelector('[data-sidebar="content"]');
      const sidebar = content.closest('[data-sidebar="sidebar"]');
      return { bots: document.querySelectorAll('[data-slot="sidebar"] [data-bot-name], [data-part="bot-bar"] [data-job-id]').length, links: sidebar.querySelectorAll('a[href^="/bots"]').length, footers: sidebar.querySelectorAll('[data-sidebar="footer"]').length, gap: Math.round(sidebar.getBoundingClientRect().bottom - content.getBoundingClientRect().bottom) };
    })()`);
  const bare = (seen: ReturnType<typeof look>) => seen.bots === 0 && seen.links === 0 && seen.footers === 0 && seen.gap === 0;
  browser.open("/");
  await browser.until("会話の一覧", CONVERSATION_LINKS, (count) => count > 0);
  const tall = look();
  run.check("左のサイドバーに bot の一覧もリンクも無く、会話の一覧が下端まで届く", bare(tall), JSON.stringify(tall));
  run.same("動いている bot がいないときは、右のバーも開くボタンも出ない", browser.eval(BAR), { count: null, expanded: null, open: false, bots: {} });
  browser.screenshot("04-sidebar");

  browser.viewport(1440, 480);
  const low = look();
  run.check("低い画面でも、会話の一覧が下端まで届く", bare(low), JSON.stringify(low));
  browser.screenshot("06-sidebar-low");
  browser.viewport(1440, 900);

  browser.open("/bots");
}

async function driveClash(run: Run): Promise<void> {
  const { browser, state } = run;
  const twin = join(state.agentsRoot, ".claude", "agents", "local", "twin.md");
  writeFileSync(twin, "---\nname: char-counter\ndescription: 標準の bot と名前が重なる、検証用の定義\ntools: Read\n---\n");
  try {
    browser.open("/bots");
    const rows = await browser.until<{ name: string; reason: number }[]>(
      "名前の重なりが一覧に出る",
      `[...document.querySelectorAll('[data-clash="true"]')].map((e) => ({ name: e.dataset.botName, reason: e.querySelector('[data-part="clash"]')?.textContent.length ?? 0 }))`,
      (found) => found.length > 0,
    );
    run.check("重なった2つの定義に理由が出る", rows.length === 2 && rows.every((row) => row.name === "char-counter" && row.reason > 0), JSON.stringify(rows));
    browser.screenshot("09-clash");
    await run.newConversation();
    await run.send("重なったままの依頼");
    const id = await run.createdId();
    await browser.until("重なったままの1通が終わる", ROOT, (root) => root !== null && root.status !== "running" && root.status !== null);
    const last = readLog(state, id).findLast((event) => event.kind === "run_finished");
    run.check("重なっている間は、依頼を始めずにファイルの名前を出す", last?.kind === "run_finished" && last.status === "error" && (last.detail ?? "").includes("local/twin.md"), JSON.stringify(last));
  } finally {
    rmSync(twin);
  }
}

async function showList(run: Run): Promise<BotSummary[]> {
  const { browser, state } = run;
  await browser.until<number>("bot の一覧", `document.querySelectorAll("[data-bot-name]").length`, (count) => count > 0);
  await sleep(400);
  const bots = await api<BotSummary[]>(state, "/api/bots");
  const rows = browser.eval<Row[]>(
    `[...document.querySelectorAll("[data-bot-name]")].map((e) => ({ name: e.dataset.botName, loadable: e.dataset.loadable, entrance: e.dataset.entrance, jobs: e.dataset.jobCount, memory: e.dataset.memoryFileCount, reason: e.querySelector('[data-part="skip-reason"]')?.textContent.length ?? 0, origin: e.dataset.origin, access: e.dataset.access, missing: e.dataset.missingAccess ?? null, clash: e.dataset.clash ?? null, notice: e.querySelector('[data-part="missing-access"]')?.textContent ?? "" }))`,
  );
  run.same(
    "一覧の行が API と同じで、最近使った順に並ぶ",
    rows.map((row) => [row.name, row.loadable, row.entrance, row.jobs, row.memory]),
    expectedOrder(bots).map((bot) => [bot.name, String(bot.loadable), String(bot.entrance), String(bot.jobCount), String(bot.memoryFileCount)]),
  );
  run.same("入口は1体", rows.filter((row) => row.entrance === "true").map((row) => row.name), ["cos"]);
  const skipped = rows.filter((row) => row.loadable === "false");
  run.check("読み込まれない定義に理由が出る", skipped.length > 0 && skipped.every((row) => row.reason > 0), JSON.stringify(skipped));
  run.same(
    "標準と追加の印と権限が API と同じ",
    rows.map((row) => [row.name, row.origin, row.access, row.missing]),
    expectedOrder(bots).map((bot) => [bot.name, bot.origin, bot.access, bot.missingAccess ?? null]),
  );
  const extra = rows.find((row) => row.origin === "local");
  run.check("許していない追加の bot に、要る権限が出る", extra?.access === "none" && extra.missing === "write" && extra.notice.includes(`bots.${extra.name}.access`), JSON.stringify(extra));
  browser.screenshot("01-list");

  return bots;
}

async function showDetail(run: Run, target: BotSummary): Promise<void> {
  const { browser, state } = run;
  browser.click(`[data-bot-name="${target.name}"] a`);
  await browser.untilTrue("bot の詳細", `document.querySelector('[data-part="definition"]') !== null`);
  const detail = await api<BotDetail>(state, `/api/bots/${encodeURIComponent(target.name)}`);
  const shown = browser.eval<{ definition: string; memory: string[]; jobs: string[] }>(
    `({ definition: document.querySelector('[data-part="definition"]').textContent, memory: [...document.querySelectorAll("[data-memory-file]")].map((e) => e.dataset.memoryFile), jobs: [...document.querySelectorAll('[data-part="jobs"] [data-job-id]')].map((e) => e.dataset.jobId) })`,
  );
  run.same("定義の原文が API と同じ", shown.definition, detail.definition);
  run.same("記憶のファイルが API と同じ", shown.memory, detail.memory.map((file) => file.file));
  run.same("過去の仕事が API と同じ", shown.jobs, detail.jobs.map((job) => job.jobId));
  await sleep(700);
  browser.screenshot("02-detail");

  const job = detail.jobs[0]!;
  browser.click(`[data-part="jobs"] [data-job-id="${job.jobId}"] a`);
  await browser.until("元の会話", ROOT, (root) => root?.id === job.conversationId && root.loaded === "true");
  const landed = await browser.until("仕事のカードへ移る", FOCUSED(job.jobId), (value) => value.focused && value.visible);
  run.same("仕事から元の会話のカードへ飛べる", landed, { focused: true, visible: true, hash: `#job-${job.jobId}` });
  browser.screenshot("03-jump");
}

export async function driveBots(run: Run): Promise<void> {
  await driveSidebar(run);
  const bots = await showList(run);
  const target = bots.find((bot) => bot.jobCount > 0 && bot.memoryFileCount > 0);
  if (!target) {
    run.check("仕事と記憶のある bot がいる", false, "seed の前提が崩れている");
    return;
  }
  await showDetail(run, target);
  await driveBotOrderUpdate(run);
  await driveClash(run);
  run.noErrors();
  run.offline();
}
