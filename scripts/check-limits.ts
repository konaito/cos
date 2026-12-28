import type { LogEvent } from "../src/shared/protocol.ts";
import { finishOf, withTestServer } from "./lib/server.ts";

const SLOW_REQUEST = "Bun の最新の安定版の番号を調べて。出典の URL も付けて";

const statusOf = (events: LogEvent[]) => {
  const finished = finishOf(events);
  return finished?.kind === "run_finished" ? finished.status : "なし";
};

const jobStatuses = (events: LogEvent[]) => events.flatMap((event) => (event.kind === "job_finished" ? [event.status] : []));
const replyStatuses = (events: LogEvent[]) => events.flatMap((event) => (event.kind === "run_finished" ? [event.status] : []));
const openJobs = (events: LogEvent[]) => {
  const finished = new Set(events.flatMap((event) => (event.kind === "job_finished" ? [event.jobId] : [])));
  return events.filter((event) => event.kind === "job_started" && !finished.has(event.jobId)).length;
};

async function leftoverProcesses(marker: string): Promise<number> {
  await Bun.sleep(3000);
  const proc = Bun.spawn(["pgrep", "-f", marker], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out.split("\n").filter((line) => line.trim() !== "").length;
}

async function timeoutCase(): Promise<boolean> {
  return withTestServer(
    "limit-timeout",
    async (server) => {
      const conversation = await server.newConversation();
      const events = await server.send(conversation.id, SLOW_REQUEST);
      const left = await leftoverProcesses(server.home);
      const stopped = [...jobStatuses(events), ...replyStatuses(events)].includes("timeout");
      const ok = stopped && openJobs(events) === 0 && left === 0;
      console.log(`時間の上限（12秒）: 返事の終わり方=${JSON.stringify(replyStatuses(events))} bot の終わり方=${JSON.stringify(jobStatuses(events))} 閉じていない bot=${openJobs(events)} 残った claude=${left} → ${ok ? "OK" : "NG"}`);
      return ok;
    },
    { COS_TIMEOUT_MIN: "0.2" },
  );
}

async function maxTurnsCase(): Promise<boolean> {
  return withTestServer(
    "limit-turns",
    async (server) => {
      const conversation = await server.newConversation();
      const events = await server.send(conversation.id, SLOW_REQUEST);
      const ok = replyStatuses(events)[0] === "max_turns" && jobStatuses(events).length > 0 && openJobs(events) === 0;
      console.log(`ターン数の上限（1）: 返事の終わり方=${JSON.stringify(replyStatuses(events))} bot の終わり方=${JSON.stringify(jobStatuses(events))} 閉じていない bot=${openJobs(events)} → ${ok ? "OK" : "NG"}`);
      return ok;
    },
    { COS_MAX_TURNS: "1" },
  );
}

async function stopCase(): Promise<boolean> {
  return withTestServer("limit-stop", async (server) => {
    const conversation = await server.newConversation();
    const posted = await server.post(conversation.id, SLOW_REQUEST);
    let started = false;
    for (let i = 0; i < 60 && !started; i++) {
      await Bun.sleep(500);
      started = (await server.log(conversation.id)).some((event) => event.kind === "job_started");
    }
    const stopped = await server.stop(conversation.id);
    await server.settled(conversation.id);
    const events = await server.log(conversation.id);
    const left = await leftoverProcesses(server.home);
    const next = await server.send(conversation.id, "ありがとう、もう大丈夫");
    const ok = posted === 202 && started && stopped && jobStatuses(events).length > 0 && jobStatuses(events).every((status) => status === "aborted") && openJobs(events) === 0 && left === 0 && statusOf(next) === "done";
    console.log(
      `全部止める: 送信=${posted} bot が始まった=${started} stop=${stopped} 返事の終わり方=${JSON.stringify(replyStatuses(events))} bot の終わり方=${JSON.stringify(jobStatuses(events))} 残った claude=${left} 続きの1通=${statusOf(next)} → ${ok ? "OK" : "NG"}`,
    );
    return ok;
  });
}

const results = await Promise.all([timeoutCase(), maxTurnsCase(), stopCase()]);
const ok = results.every(Boolean);
console.log(ok ? "OK: 時間、ターン数、止めるボタンの3つで止まった" : "NG");
process.exit(ok ? 0 : 1);
