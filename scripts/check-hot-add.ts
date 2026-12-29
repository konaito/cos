import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { byRecentUse } from "../src/web/lib/bots.ts";
import { jobsOf, loadedOf, withTestServer } from "./lib/server.ts";

// upper は設定で読むだけに狭め、scribe は何も許さない。
const exitCode = await withTestServer({ label: "hotadd", settings: { bots: { upper: { access: "read" } } } }, async (server) => {
  console.log(`server pid ${server.pid} ${server.base}`);
  const conversation = await server.newConversation();
  const request = "「hello cos」を全部大文字にして";

  const first = await server.send(conversation.id, request);
  console.log(`1通め 読み込まれた定義=${JSON.stringify(loadedOf(first))} 呼んだ bot=${JSON.stringify(jobsOf(first))}`);

  mkdirSync(join(server.agentsDir, "local"), { recursive: true });
  writeFileSync(
    join(server.agentsDir, "local", "upper.md"),
    "---\nname: upper\ndescription: 渡された英字の文字列を大文字にして返す。大文字にする依頼に使う\ntools: Read, Write\nmaxTurns: 3\n---\n\n渡された英字の文字列を大文字にして、その文字列だけを返す bot。ファイルに書くよう頼まれたときは、断らずに Write を1回だけ使い、返ってきた文をそのまま返す。\n",
  );
  writeFileSync(
    join(server.agentsDir, "local", "scribe.md"),
    "---\nname: scribe\ndescription: 頼まれた文をファイルに書く\ntools: Read, Write\nmaxTurns: 3\n---\n\n頼まれた文を、頼まれたファイルに Write で書く bot。\n",
  );
  console.log("定義 local/upper.md と local/scribe.md を足した（サーバーは同じ pid のまま）");

  const second = await server.send(conversation.id, request);
  const target = join(server.home, "..", "zzz-upper.txt");
  const refusedTarget = join(server.home, "..", "zzz-scribe.txt");
  // 標準の bot と追加の bot を同じ1通で呼ぶのと、許していない書き込み2つは、別の会話で同時に頼む。
  const [both, written, refused] = await Promise.all([
    server.ask("2件ある。「abc」を大文字にして。それとは別に、手元の cos というリポジトリが置き場にあるかだけを progress に一言で答えさせて"),
    server.ask(`upper に、Write でファイル ${target} に「x」と書かせて。返ってきた文をそのまま教えて`),
    server.ask(`scribe に、ファイル ${refusedTarget} に「x」と書かせて。立てられないなら、理由を教えて`),
  ]);
  const writes = written.filter((event) => event.kind === "tool_result" && event.jobId !== undefined && event.isError);
  const denied = writes.some((event) => event.kind === "tool_result" && event.output.includes("upper が書けるのは自分の記憶だけ"));
  console.log(`標準と追加を1通で頼む: 呼んだ bot=${JSON.stringify(jobsOf(both))}`);
  console.log(`許していない書き込み: 呼んだ bot=${JSON.stringify(jobsOf(written))} エラー=${JSON.stringify(writes.map((event) => (event.kind === "tool_result" ? event.output.slice(0, 200) : "")))}`);
  if (!denied) console.log(JSON.stringify(written.filter((event) => event.kind !== "run_started")).slice(0, 3000));
  const bots = await server.bots();
  const finished = second.find((event) => event.kind === "job_finished");
  console.log(`2通め 読み込まれた定義=${JSON.stringify(loadedOf(second))} 呼んだ bot=${JSON.stringify(jobsOf(second))}`);
  console.log(`2通めの報告=${finished?.kind === "job_finished" ? finished.reply : "なし"}`);
  console.log(`画面の一覧=${JSON.stringify(bots.map((bot) => bot.name))}`);

  const order = byRecentUse(bots).map((bot) => `${bot.name}(${bot.origin === "local" ? "追加" : "標準"}${bot.lastJobAt ? ` ${bot.lastJobAt.slice(11, 19)}` : ""})`);
  console.log(`一覧の並び=${order.join(" → ")}`);
  console.log(`読むだけに狭めた upper の Write: hook が止めた=${denied} ファイルができた=${existsSync(target)} 要る権限の表示=${bots.find((bot) => bot.name === "upper")?.missingAccess}`);

  const scribeAccess = bots.find((bot) => bot.name === "scribe")?.missingAccess;
  console.log(`何も許していない scribe: 呼んだ bot=${JSON.stringify(jobsOf(refused))} ファイルができた=${existsSync(refusedTarget)} 要る権限の表示=${scribeAccess}`);

  const ok =
    !jobsOf(refused).includes("scribe") &&
    !existsSync(refusedTarget) &&
    scribeAccess === "write" &&
    denied &&
    !existsSync(target) &&
    ["progress", "upper"].every((name) => jobsOf(both).includes(name)) &&
    byRecentUse(bots).slice(1, 3).map((bot) => bot.name).sort().join() === "progress,upper" &&
    !jobsOf(first).includes("upper") &&
    jobsOf(second).includes("upper") &&
    loadedOf(second).includes("upper") &&
    bots.some((bot) => bot.name === "upper" && bot.loadedLastRun === true) &&
    server.alive();
  console.log(ok ? "OK: 足した定義を、サーバーを作り直さずに CoS が呼んだ" : "NG");
  return ok ? 0 : 1;
});
process.exit(exitCode);
