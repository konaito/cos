import type { LogEvent } from "../src/shared/protocol.ts";
import { endOf, openJobs, replyStatuses, withTestServer } from "./lib/server.ts";

const SLOW_REQUEST = "Bun の最新の安定版の番号を調べて。出典の URL も付けて";

const jobStatuses = (events: LogEvent[]) => events.flatMap((event) => (event.kind === "job_finished" ? [event.status] : []));

async function leftoverProcesses(marker: string): Promise<number> {
  await Bun.sleep(3000);
  const proc = Bun.spawn(["pgrep", "-f", marker], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out.split("\n").filter((line) => line.trim() !== "").length;
}

async function timeoutCase(): Promise<boolean> {
  return withTestServer({ label: "limit-timeout", env: { COS_TIMEOUT_MIN: "0.2" } }, async (server) => {
    const events = await server.ask(SLOW_REQUEST);
    const left = await leftoverProcesses(server.home);
    const stopped = [...jobStatuses(events), ...replyStatuses(events)].includes("timeout");
    const ok = stopped && openJobs(events).length === 0 && left === 0;
    console.log(`時間の上限（12秒）: 返事の終わり方=${JSON.stringify(replyStatuses(events))} bot の終わり方=${JSON.stringify(jobStatuses(events))} 閉じていない bot=${openJobs(events).length} 残った claude=${left} → ${ok ? "OK" : "NG"}`);
    return ok;
  });
}

async function maxTurnsCase(): Promise<boolean> {
  return withTestServer({ label: "limit-turns", env: { COS_MAX_TURNS: "1" } }, async (server) => {
    const events = await server.ask(SLOW_REQUEST);
    const ok = replyStatuses(events)[0] === "max_turns" && jobStatuses(events).length > 0 && openJobs(events).length === 0;
    console.log(`ターン数の上限（1）: 返事の終わり方=${JSON.stringify(replyStatuses(events))} bot の終わり方=${JSON.stringify(jobStatuses(events))} 閉じていない bot=${openJobs(events).length} → ${ok ? "OK" : "NG"}`);
    return ok;
  });
}

async function stopCase(): Promise<boolean> {
  return withTestServer({ label: "limit-stop" }, async (server) => {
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
    const ok = posted === 202 && started && stopped && jobStatuses(events).length > 0 && jobStatuses(events).every((status) => status === "aborted") && openJobs(events).length === 0 && left === 0 && endOf(next) === "done";
    console.log(
      `全部止める: 送信=${posted} bot が始まった=${started} stop=${stopped} 返事の終わり方=${JSON.stringify(replyStatuses(events))} bot の終わり方=${JSON.stringify(jobStatuses(events))} 残った claude=${left} 続きの1通=${endOf(next)} → ${ok ? "OK" : "NG"}`,
    );
    return ok;
  });
}

const results = await Promise.all([timeoutCase(), maxTurnsCase(), stopCase()]);
const ok = results.every(Boolean);
console.log(ok ? "OK: 時間、ターン数、止めるボタンの3つで止まった" : "NG");
process.exit(ok ? 0 : 1);
