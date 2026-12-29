import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerState } from "../../../../../src/shared/protocol.ts";
import { CARDS, COUNTS, ROOT } from "../lib/page.ts";
import { CLAUDE_DIR, FIXTURES } from "../lib/place.ts";
import { sleep } from "../lib/process.ts";
import { Run } from "../lib/run.ts";
import { api, jobStatuses, readLog } from "../lib/server.ts";
import { buildSeeds, writeSeed } from "../seed.ts";

async function showStopped(run: Run): Promise<void> {
  const { browser, state } = run;
  for (const status of ["timeout", "max_turns", "error", "aborted"] as const) {
    await run.openConversation(`c-seed-${status.replace("_", "-")}`);
    const root = browser.eval(ROOT);
    const counts = browser.eval(COUNTS);
    run.same(`${status} が状態と表示に出る`, { status: root?.status, notice: counts.notices.at(-1)?.status }, { status, notice: status });
    const stopped = jobStatuses(readLog(state, `c-seed-${status.replace("_", "-")}`));
    if (stopped.size > 0) {
      run.same(
        `${status} で閉じた委譲のカードも同じ状態`,
        browser.eval(CARDS).map((card) => [card.id, card.status]),
        [...stopped.entries()],
      );
    }
    browser.screenshot(`01-${status}`);
  }
}

async function showInterrupted(run: Run): Promise<void> {
  const { browser } = run;
  await run.openConversation("c-seed-interrupted");
  await browser.until("途中で終わった記録が aborted になる", ROOT, (root) => root?.status === "aborted", 30_000);
  const cut = browser.eval(COUNTS);
  const cutCards = browser.eval(CARDS);
  run.check(
    "途中で終わった記録は aborted で、止めるボタンを出さない",
    !cut.stop && cut.notices.at(-1)?.interrupted === "true" && cutCards.every((card) => card.status === "aborted"),
    JSON.stringify({ notices: cut.notices, cards: cutCards.map((card) => card.status) }),
  );
  browser.screenshot("02-interrupted");
}

async function confirmLate(run: Run): Promise<void> {
  const { browser, state } = run;
  // サーバーは、開いた会話の途中の返事を閉じる。閉じられないのは、控えが欠け、Claude Code の記録も読めないときだけ。
  const openRecord = "c-seed-open-record";
  writeSeed(state.home, { ...buildSeeds(FIXTURES).find((seed) => seed.id === "c-seed-interrupted")!, id: openRecord });
  const record = join(state.home, "conversations", `${openRecord}.json`);
  const unreadable = crypto.randomUUID();
  writeFileSync(record, JSON.stringify({ ...(JSON.parse(readFileSync(record, "utf8")) as object), sessionId: unreadable }));
  appendFileSync(`${record}l`, "{\n");
  mkdirSync(join(CLAUDE_DIR, "projects", "unreadable"), { recursive: true });
  writeFileSync(join(CLAUDE_DIR, "projects", "unreadable", `${unreadable}.jsonl`), "");
  const summaryPath = `/api/conversations/${openRecord}`;
  browser.abortRequests(summaryPath);
  try {
    await run.openConversation(openRecord);
    await sleep(1500);
    run.same("動いているかの確認が届かない間は、中断と決めつけない", browser.eval(ROOT)?.status, "running");
  } finally {
    browser.restoreRequests();
  }
  const recovered = await browser.until("確認が届くと中断になる", ROOT, (root) => root?.status === "aborted", 30_000);
  run.same("確認の通信が1回落ちても、届いた後に中断になる", [recovered?.status, browser.eval(COUNTS).notices.at(-1)?.interrupted], ["aborted", "true"]);
}

async function showRecordedLimit(run: Run, alreadyLimited: boolean): Promise<void> {
  const { browser, state } = run;
  await run.openConversation("c-seed-usage-limit");
  const seedLimit = readLog(state, "c-seed-usage-limit").find((event) => event.kind === "run_finished");
  const limited = browser.eval(COUNTS);
  const seedResets = seedLimit?.kind === "run_finished" ? seedLimit.limit?.resetsAt : undefined;
  run.same(
    "記録の利用上限が、戻る時刻つきで1つ出る",
    limited.banners.map((banner) => [banner.resetsAt, banner.expired, banner.source]),
    [[String(seedResets), String(seedResets !== undefined && seedResets * 1000 <= Date.now()), "conversation"]],
  );
  run.same("利用上限の状態", browser.eval(ROOT)?.status, "usage_limit");
  browser.screenshot("03-usage-limit-record");

  if (!alreadyLimited) {
    await run.openConversation("c-seed-plain");
    const plain = browser.eval(COUNTS);
    run.same("普通に終わった会話には何も出ない", { notices: plain.notices.length, banners: plain.banners.length }, { notices: 0, banners: 0 });
  } else {
    console.log("SKIP limits / 普通に終わった会話（このサーバーは前の drive で利用上限に当たっている）");
  }
}

async function hitLimit(run: Run): Promise<void> {
  const { browser, state } = run;
  await run.newConversation();
  await run.send("上限に当たる依頼");
  await run.status("usage_limit");
  const serverAfter = await api<ServerState>(state, "/api/state");
  const live = browser.eval(COUNTS);
  run.same(
    "送って利用上限に当たると、サーバーの戻る時刻が出る",
    live.banners.map((banner) => [banner.resetsAt, banner.expired]),
    [[String(serverAfter.limit?.resetsAt), "false"]],
  );
  browser.screenshot("04-usage-limit-live");
  browser.open("/bots");
  const onBots = await browser.until("bot の画面の利用上限", COUNTS, (value) => value.banners.length === 1);
  run.same("会話の外でも利用上限が出る", onBots.banners[0]?.source, "server");
}

export async function driveLimits(run: Run): Promise<void> {
  const serverBefore = await api<ServerState>(run.state, "/api/state");
  await showStopped(run);
  await showInterrupted(run);
  await confirmLate(run);
  await showRecordedLimit(run, serverBefore.limit !== undefined);
  await hitLimit(run);
  run.noErrors();
  run.offline();
}
