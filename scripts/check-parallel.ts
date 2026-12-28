import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LogEvent } from "../src/shared/protocol.ts";
import { claudesUnder, finishOf, withTestServer } from "./lib/server.ts";

// 同じ bot を1つの会話で3体、別の会話で1体、同時に動かす。その間に話しかけ、1体を止める。
const SECONDS = 40;
const slow = `---
name: slow-echo
description: 渡された合言葉を、時間をかけてそのまま返す試験用の bot。合言葉を頼まれたときに使う
tools: Bash
maxTurns: 4
cos-access: write
---

Bash で \`echo 始 && sleep ${SECONDS} && echo 終\` を1回だけ実行し、渡された合言葉だけを返す。
`;

const started = (events: LogEvent[]) => events.flatMap((event) => (event.kind === "job_started" ? [event] : []));
const statusOf = (events: LogEvent[], jobId: string) => events.flatMap((event) => (event.kind === "job_finished" && event.jobId === jobId ? [event.status] : [])).at(-1);
const TOKEN = /(?:ALFA|BRAVO)-\d/g;

const code = await withTestServer("parallel", async (server) => {
  writeFileSync(join(server.agentsDir, "slow-echo.md"), slow);
  const [a, b] = [(await server.newConversation()).id, (await server.newConversation()).id];
  const replied = async (id: string) => {
    for (let i = 0; i < 240; i++) {
      if (!(await server.get(id)).replying) return;
      await Bun.sleep(250);
    }
    throw new Error("CoS の返事が60秒で終わらなかった");
  };
  await Promise.all([
    server.post(a, "slow-echo に合言葉 ALFA-1、ALFA-2、ALFA-3 を1体に1つずつ頼んで。3件は独立").then(() => replied(a)),
    server.post(b, "slow-echo に合言葉 BRAVO-1 を頼んで").then(() => replied(b)),
  ]);
  const jobs = { a: started(await server.log(a)), b: started(await server.log(b)) };

  const whileWaiting = await claudesUnder(server.pid);
  const before = (await server.log(a)).length;
  const askedAt = Date.now();
  await server.post(a, "いまどうなってる？ 合言葉ごとに教えて");
  await replied(a);
  const waited = (Date.now() - askedAt) / 1000;
  const during = await server.log(a, before);
  const answer = during.flatMap((event) => (event.kind === "text" && event.jobId === undefined ? [event.text] : [])).join("\n");
  const early = !(await server.log(a)).some((event) => event.kind === "job_finished");

  const target = jobs.a.find((job) => job.prompt.includes("ALFA-2"))!;
  const stopped = await server.stopBot(a, target.jobId);
  await Promise.all([server.settled(a), server.settled(b)]);
  const afterAll = await claudesUnder(server.pid);
  const [endA, endB] = [await server.log(a), await server.log(b)];
  const last = [endA, endB].map((events) => finishOf(events)).map((event) => (event?.kind === "run_finished" ? event.status : "なし"));

  console.log(`返事までの時間=${waited.toFixed(1)}秒 返事=${JSON.stringify(answer.slice(0, 300))}`);
  console.log(`会話A=${JSON.stringify(jobs.a.map((job) => [job.jobId, statusOf(endA, job.jobId)]))} 会話B=${JSON.stringify(jobs.b.map((job) => [job.jobId, statusOf(endB, job.jobId)]))}`);
  console.log(`bot だけが動いている間の claude=${whileWaiting} 全部終わった後の claude=${afterAll}`);
  const checks: [string, boolean][] = [
    ["bot 4体だけが動いている間、claude のプロセスは4つで、CoS の分は0", whileWaiting === 4],
    ["全部終わった後、claude のプロセスは0", afterAll === 0],
    ["同じ bot が、会話Aで3体、会話Bで1体、別々の ID で立った", jobs.a.length === 3 && jobs.b.length === 1 && new Set([...jobs.a, ...jobs.b].map((job) => job.jobId)).size === 4],
    ["bot が動いている間に、CoS の返事が返った", early && answer !== ""],
    ["会話Aの様子に出たのは、会話Aの3体だけ", new Set(answer.match(TOKEN)).size === 3 && !answer.includes("BRAVO")],
    ["1体だけを止めた", stopped && statusOf(endA, target.jobId) === "aborted"],
    ["残りの3体は最後まで動いた", [...jobs.a.filter((job) => job !== target).map((job) => statusOf(endA, job.jobId)), ...jobs.b.map((job) => statusOf(endB, job.jobId))].every((status) => status === "done")],
    ["終わった知らせを受けた返事が done", last.every((status) => status === "done") && [endA, endB].every((events) => events.some((event) => event.kind === "notices"))],
  ];
  for (const [name, ok] of checks) console.log(`${ok ? "OK" : "NG"}: ${name}`);
  return checks.every(([, ok]) => ok) ? 0 : 1;
});
process.exit(code);
