import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { LogEvent } from "../src/shared/protocol.ts";
import { endOf, jobsOf, textsOf, withTestServer } from "./lib/server.ts";

// 合う bot がいない仕事を1通で頼む。bot-maker が作って試し、できた bot が元の仕事をするまでを見る。
const exitCode = await withTestServer({ label: "addbot" }, async (server) => {
  const local = join(server.agentsDir, "local");
  const files = () => (existsSync(local) ? readdirSync(local).filter((file) => file.endsWith(".md")) : []);
  const textOf = (events: LogEvent[]) => `${endOf(events)} ${textsOf(events).at(-1)?.replaceAll("\n", " ").slice(0, 400) ?? ""}`;

  const conversation = await server.newConversation();
  const events = await server.send(conversation.id, "「ひまわり、すいか、かぶとむし」を、五・七・五の俳句にしてほしい。夏の句で");
  const added = files();
  console.log(`呼んだ bot=${JSON.stringify(jobsOf(events))} 置き場=${JSON.stringify(added)}`);
  for (const file of added) console.log(readFileSync(join(local, file), "utf8"));
  for (const event of events) if (event.kind === "job_started") console.log(`  job ${event.botId}${event.parentJobId ? "（bot-maker の下）" : "（CoS の下）"}: ${event.prompt.replaceAll("\n", " ").slice(0, 160)}`);
  for (const event of events) if (event.kind === "job_finished") console.log(`  報告 ${event.botId}: ${event.status} ${event.reply.replaceAll("\n", " ").slice(0, 300)}`);
  console.log(`返事=${textOf(events)}`);
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", local, ...args]).stdout.toString().trim();
  console.log(`local/ の履歴=${git("log", "--format=%an %s")}`);

  const read = (file: string) => readFileSync(join(local, file), "utf8");
  const before = new Map(added.map((file) => [file, read(file)]));
  const fixed = await server.send(conversation.id, `${added[0]?.replace(/\.md$/, "") ?? "さっきの bot"} を直して。句は1つだけ返すようにして`);
  console.log(`直す頼み: 呼んだ bot=${JSON.stringify(jobsOf(fixed))} 返事=${textOf(fixed)}`);
  for (const event of [...events, ...fixed]) if ((event.kind === "run_finished" || event.kind === "job_finished") && event.status !== "done") console.log(`  失敗 ${event.kind}: ${JSON.stringify(event).slice(0, 600)}`);
  const changed = added.filter((file) => read(file) !== before.get(file));
  // 前の版は、手元の git の過去のコミットから取り出せる。
  const kept = changed.every((file) => git("log", "--format=%H", "--", file).split("\n").some((commit) => git("show", `${commit}:${file}`) === before.get(file)!.trim()));

  const names = added.map((file) => file.replace(/\.md$/, ""));
  const started = events.flatMap((event) => (event.kind === "job_started" ? [event] : []));
  const checks = {
    "CoS が bot-maker に渡した": started.some((job) => job.botId === "bot-maker" && !job.parentJobId),
    "bot が足された": names.length > 0,
    "bot-maker が足した bot を試した": started.some((job) => names.includes(job.botId) && job.parentJobId !== undefined),
    "足した bot が元の仕事を受けた": started.some((job) => names.includes(job.botId) && job.parentJobId === undefined),
    "履歴が残った": git("log", "--format=%s").includes("を足す"),
    "直す頼みで定義が書き換わった": changed.length > 0,
    "直す前の版が残った": changed.length > 0 && kept,
  };
  for (const [name, passed] of Object.entries(checks)) console.log(`${passed ? "OK" : "NG"}: ${name}`);
  return Object.values(checks).every(Boolean) && server.alive() ? 0 : 1;
});
process.exit(exitCode);
