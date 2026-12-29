import type { LogEvent } from "../src/shared/protocol.ts";
import { controlFile, readJson, removeFile, serverFile, writeJson, type Control, type ServerStatus } from "../src/server/updatefiles.ts";
import { claudesOf, textsOf, withTestServer } from "./lib/server.ts";

// 本物の Claude Code で、bot の道具の途中に更新役の指示を出し、サーバーを立て直す。
// 頼み直さなくても、bot が同じセッションの続きから終わり、報告が届くことを見る。
const steps = `---
name: stepper
description: 渡された合言葉を、3回に分けて確かめて返す試験用の bot。stepper と名指しされたときに使う
tools: Bash
maxTurns: 12
cos-access: write
---

Bash で \`sleep 6 && echo 段1\`、\`sleep 6 && echo 段2\`、\`sleep 6 && echo 段3\` を、この順に1つずつ別の呼び出しで実行する。
3つとも出力を見たら、渡された合言葉と、見た段を順に1行で返す。
`;

async function until<T>(what: string, check: () => Promise<T | undefined | false>): Promise<T> {
  for (let i = 0; i < 360; i++) {
    const found = await check();
    if (found) return found;
    await Bun.sleep(250);
  }
  throw new Error(`90秒待っても起きない: ${what}`);
}

const ok = await withTestServer({ label: "update" }, async (server) => {
  server.define("stepper", steps);
  const port = Number(new URL(server.base).port);
  const hold = (mode: Control["mode"]) => writeJson(controlFile(server.home), { id: "check", mode, until: Date.now() + 5 * 60_000 } satisfies Control);
  const { id } = await server.newConversation();
  await server.post(id, "stepper に、合言葉 KIWI を渡して頼んで");
  const ran = (events: LogEvent[]) => events.flatMap((event) => (event.kind === "tool_result" && event.jobId !== undefined && !event.isError ? (/段\d/.exec(event.output) ?? []) : []));
  await until("bot の段1", async () => ran(await server.log(id)).length >= 1);

  hold("pause");
  const asked = Date.now();
  await server.post(id, "更新中でも聞こえてる？ 1行で答えて");
  await until("続きから動かせる形で止まる", async () => {
    const status = readJson<ServerStatus>(serverFile(server.home, port));
    return status?.closed === true && status.controlId === "check";
  });
  const pausedMs = Date.now() - asked;
  const left = await claudesOf(server.home);
  await server.restart(() => hold("drain"));
  removeFile(controlFile(server.home));

  const answeredMs = await until("持ち主の文への答え", async () => {
    const events = await server.log(id);
    const at = events.findIndex((event) => event.kind === "user" && event.text.startsWith("更新中でも"));
    return at !== -1 && events.slice(at).some((event) => event.kind === "text" && event.jobId === undefined) && Date.now() - asked;
  });
  await until("bot の終わり", async () => (await server.log(id)).some((event) => event.kind === "job_finished"));
  await server.settled(id);
  const events = await server.log(id);
  const finished = events.filter((event) => event.kind === "job_finished");
  const seen = ran(events);
  const good = left === 0 && finished.length === 1 && finished[0]!.status === "done" && finished[0]!.reply.includes("KIWI") && new Set(seen).size === 3 && events.every((event) => event.kind !== "job_resumed") && textsOf(events).length >= 3;
  console.log(`${good ? "OK" : "NG"} 止まるまで=${pausedMs}ms 残った claude=${left} 答えるまで=${answeredMs}ms 動いた段=${seen.join(",")} 終わり=${finished.map((event) => `${event.status}: ${event.reply}`).join(" / ")}`);
  console.log(textsOf(events).map((text) => `CoS: ${text}`).join("\n"));
  return good;
});
process.exit(ok ? 0 : 1);
