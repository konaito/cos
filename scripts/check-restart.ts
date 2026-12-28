import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogEvent } from "../src/shared/protocol.ts";
import { claudePids, type TestServer, withTestServer } from "./lib/server.ts";

// bot が動いている間にサーバーを落とし、claude が残らないことと、立て直して続きを頼めることを見る。
// 返事の途中で渡した文が、直後に返事を止めても消えないことも見る。
const nap = `---
name: napper
description: 渡された秒数だけ待ち、合言葉を返す試験用の bot。napper と名指しされたときに使う
tools: Bash
maxTurns: 6
cos-access: write
---

Bash で \`echo 始 && sleep <秒数> && echo 終\` を1回だけ実行し、渡された合言葉だけを返す。
`;

const until = async (what: string, check: () => Promise<boolean>) => {
  for (let i = 0; i < 180; i++) {
    if (await check()) return;
    await Bun.sleep(250);
  }
  throw new Error(`45秒待っても起きない: ${what}`);
};
const alive = (pids: number[]) => pids.filter((pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
});
const replies = (events: LogEvent[]) => events.flatMap((event) => (event.kind === "text" && event.jobId === undefined ? [event.text] : [])).join("\n");

async function killed(name: "SIGTERM" | "SIGKILL"): Promise<boolean> {
  const home = join(mkdtempSync(join(tmpdir(), "cos-restart-home-")), "home");
  const withHome = <T>(run: (server: TestServer) => Promise<T>) => withTestServer(`restart-${name}`, async (server) => {
    writeFileSync(join(server.agentsDir, "napper.md"), nap);
    return run(server);
  }, { COS_HOME: home });
  const { id, pids } = await withHome(async (server) => {
    const { id } = await server.newConversation();
    await server.post(id, "napper に、60秒待って合言葉 KIWI を返すよう頼んで");
    await until("bot の Bash", async () => (await server.log(id)).some((event) => event.kind === "tool_call" && event.jobId !== undefined));
    await until("CoS の返事の終わり", async () => !(await server.get(id)).replying);
    const pids = await claudePids(server.pid);
    process.kill(server.pid, name);
    return { id, pids };
  });
  const events = await withHome(async (server) => {
    // 控えに残った分は、サーバーが待ち受けを始める前に止める。
    const left = alive(pids);
    const before = await server.log(id);
    const after = await server.send(id, "さっきの napper に、もう待たなくていいから合言葉だけ返すよう、続きを頼んで");
    return { left, before, after };
  });
  const closed = events.before.some((event) => event.kind === "job_finished" && event.status === "aborted");
  const resumed = events.after.some((event) => event.kind === "job_resumed") && replies(events.after).includes("KIWI");
  const ok = pids.length === 1 && events.left.length === 0 && closed && resumed;
  console.log(`${ok ? "OK" : "NG"} ${name}: 落とす前の claude=${pids.length} 立て直した後に残った claude=${events.left.length} 止まったと記録=${closed} 続きを頼めた=${resumed}`);
  return ok;
}

async function stopAfterMidway(): Promise<boolean> {
  return withTestServer("restart-midway", async (server) => {
    writeFileSync(join(server.agentsDir, "napper.md"), nap);
    const { id } = await server.newConversation();
    await server.post(id, "napper を1体立てて、5秒待って MOMO を返すよう頼んで。その後に list_bots を1回ずつ、続けて8回呼んで、毎回の状態を1行ずつ書いて");
    await until("CoS の最初の道具", async () => (await server.log(id)).some((event) => event.kind === "job_started"));
    await server.post(id, "追加で聞きたい。1たす1はいくつ？ 数字の後に「ANZU」と書いて");
    await until("途中で渡る", async () => (await server.log(id)).some((event) => event.kind === "user" && event.during === true || event.kind === "run_finished"));
    const during = (await server.log(id)).some((event) => event.kind === "user" && event.during === true);
    const stopped = await server.stop(id, "reply");
    await server.settled(id);
    const answered = replies(await server.log(id)).includes("ANZU");
    const ok = during && stopped && answered;
    console.log(`${ok ? "OK" : "NG"} 途中で渡した直後に止める: 途中で渡った=${during} 止めた=${stopped} その文に答えた=${answered}`);
    return ok;
  });
}

const results = await Promise.all([killed("SIGTERM"), killed("SIGKILL"), stopAfterMidway()]);
process.exit(results.every(Boolean) ? 0 : 1);
