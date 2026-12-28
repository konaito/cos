import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { finishOf, withTestServer } from "./lib/server.ts";

const exitCode = await withTestServer("parallel", async (server) => {
  writeFileSync(
    join(server.agentsDir, "upper.md"),
    "---\nname: upper\ndescription: 渡された英字の文字列を大文字にして返す。大文字にする依頼に使う\ntools: Bash\nmaxTurns: 4\n---\n\n渡された英字の文字列を大文字にして返す bot。最初に Bash で `sleep 8` を1回だけ実行し、その後に大文字にした文字列だけを返す。\n",
  );
  const conversation = await server.newConversation();
  const events = await server.send(conversation.id, "「hello cos」を全部大文字にして。それとは別件で、Bun の最新の安定版の番号を調べて。一言でいい");

  const jobs = events.filter((event) => event.kind === "job_started" || event.kind === "job_finished");
  const order = jobs.map((event) => `${event.kind === "job_started" ? "始" : "終"}:${event.botId}`);
  const firstFinish = jobs.findIndex((event) => event.kind === "job_finished");
  const startedBeforeFirstFinish = new Set(jobs.slice(0, firstFinish === -1 ? 0 : firstFinish).map((event) => event.botId));
  const statuses = jobs.flatMap((event) => (event.kind === "job_finished" ? [`${event.botId}=${event.status}`] : []));
  const finished = finishOf(events);
  const status = finished?.kind === "run_finished" ? finished.status : "なし";

  console.log(`委譲の順=${JSON.stringify(order)}`);
  console.log(`委譲の終わり方=${JSON.stringify(statuses)} 1通の終わり方=${status}`);
  const ok =
    startedBeforeFirstFinish.has("upper") && startedBeforeFirstFinish.has("researcher") && statuses.length === 2 && statuses.every((item) => item.endsWith("=done")) && status === "done";
  console.log(ok ? "OK: 別々の2体が、どちらかが終わる前に両方とも始まった" : "NG");
  return ok ? 0 : 1;
});
process.exit(exitCode);
