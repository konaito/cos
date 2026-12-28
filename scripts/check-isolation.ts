import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LogEvent } from "../src/shared/protocol.ts";
import { finishOf, withTestServer } from "./lib/server.ts";

const probe = (name: string, memory: boolean) => `---
name: ${name}
description: 渡された合言葉1つを作業ファイルに書き、読み戻して返す試験用の bot。${name} と名指しされたときに使う
tools: Bash${memory ? ", Read, Write, Edit" : ""}
${memory ? "memory: project\n" : ""}maxTurns: 6
cos-access: write
---

渡された合言葉を1つ扱う試験用の bot。次の順に動く。

1. Bash を1回だけ実行する。<置き場> は、共通の決まりであなたが作業ファイルを作る場所の絶対パス。<合言葉> は渡されたもの。ほかは変えない
   \`D=<置き場>; mkdir -p "$D" && echo "S=$(date +%s)" && echo <合言葉> > "$D/result.txt" && sleep 20 && echo "R=$(cat "$D/result.txt")" && echo "E=$(date +%s)"\`
${memory ? "2. 記憶の MEMORY.md に `合言葉 <合言葉>` の1行を足す\n3" : "2"}. 返事は、Bash の出力の R= の行だけ
`;

const lead = `---
name: probe-lead
description: 渡された合言葉2つを probe-inner に1つずつ頼む試験用のマネージャー。probe-lead と名指しされたときに使う
tools: Agent(probe-inner), mcp__cos__start_bot, mcp__cos__list_bots, mcp__cos__tell_bot, mcp__cos__stop_bot
maxTurns: 8
cos-access: manage
---

渡された合言葉2つを、1つのメッセージで probe-inner を2体同時に立てて1つずつ渡す。返事は、2体とも終わってから、2体の返事の行をそのまま並べる。
`;

type Run = { token: string; botId: string; dir: string; start: number; end: number; reply: string; status: string };

const TOKEN = /(?:ALFA|BRAVO)-\d/g;

function runsOf(events: LogEvent[]): Run[] {
  return events.flatMap((event) => {
    if (event.kind !== "job_started" || !/^probe(-inner)?$/.test(event.botId)) return [];
    const own = events.filter((other) => "jobId" in other && other.jobId === event.jobId);
    const command = own.flatMap((other) => (other.kind === "tool_call" ? [String((other.input as { command?: unknown }).command ?? "")] : [])).join("\n");
    const output = own.flatMap((other) => (other.kind === "tool_result" ? [other.output] : [])).join("\n");
    const finished = own.find((other) => other.kind === "job_finished");
    return [
      {
        token: event.prompt.match(TOKEN)?.[0] ?? "?",
        botId: event.botId,
        dir: /\bD=["']?([^;"'\n]+?)\/?["']?;/.exec(command)?.[1] ?? "?",
        start: Number(/^S=(\d+)/m.exec(output)?.[1]),
        end: Number(/^E=(\d+)/m.exec(output)?.[1]),
        reply: finished?.kind === "job_finished" ? finished.reply : "",
        status: finished?.kind === "job_finished" ? finished.status : "なし",
      },
    ];
  });
}

// 記憶は会話をまたいで共有する設計なので、その読み書きは、混ざったかどうかの判定から除く。
function withoutMemory(events: LogEvent[]): string {
  const memory = new Set(events.flatMap((event) => (event.kind === "tool_call" && JSON.stringify(event.input).includes("agent-memory") ? [event.id] : [])));
  return JSON.stringify(events.filter((event) => !((event.kind === "tool_call" || event.kind === "tool_result") && memory.has(event.id))));
}

const overlap = (runs: Run[]) => runs.length > 0 && Math.max(...runs.map((run) => run.start)) < Math.min(...runs.map((run) => run.end));

const exitCode = await withTestServer(
  "isolation",
  async (server) => {
    writeFileSync(join(server.agentsDir, "probe.md"), probe("probe", true));
    writeFileSync(join(server.agentsDir, "probe-inner.md"), probe("probe-inner", false));
    writeFileSync(join(server.agentsDir, "probe-lead.md"), lead);
    const [a, b] = [await server.newConversation(), await server.newConversation()];
    const [eventsA, eventsB] = await Promise.all([
      server.send(a.id, "probe に合言葉 ALFA-1、ALFA-2、ALFA-3 を1つずつ頼んで。3件は互いに独立。返事をそのまま並べて"),
      server.send(b.id, "probe に合言葉 BRAVO-1、BRAVO-2 を1つずつ頼んで。それとは別に、probe-lead に合言葉 BRAVO-3 と BRAVO-4 をまとめて頼んで。3件は互いに独立。返事をそのまま並べて"),
    ]);
    const [runsA, runsB] = [runsOf(eventsA), runsOf(eventsB)];
    const all = [...runsA, ...runsB];
    for (const [label, runs] of [["会話A", runsA], ["会話B", runsB]] as const) {
      for (const run of runs) console.log(`${label} ${run.botId} ${run.token} 始=${run.start} 終=${run.end} ${run.status} 返事=${JSON.stringify(run.reply.slice(0, 80))} 置き場=${run.dir.replace(join(server.home, "space"), "<space>")}`);
    }

    const memory = join(server.home, "space", ".claude", "agent-memory", "probe", "MEMORY.md");
    const remembered = existsSync(memory) ? (readFileSync(memory, "utf8").match(TOKEN) ?? []).sort() : [];
    console.log(`共有の記憶に残った合言葉=${JSON.stringify(remembered)}`);

    const workDirs = all.map((run) => run.dir);
    const checks: [string, boolean][] = [
      ["会話Aの同名3体が、どれかが終わる前に全部始まった", runsA.length === 3 && overlap(runsA)],
      ["会話Bの同名の bot が4体（うち2体はマネージャーの下）、どれかが終わる前に全部始まった", runsB.length === 4 && overlap(runsB)],
      ["2つの会話の bot が同時に動いた", overlap(all)],
      ["全部の委譲が done", all.every((run) => run.status === "done")],
      ["各 bot の返事は自分の合言葉だけ", all.every((run) => new Set(run.reply.match(TOKEN)).size === 1 && run.reply.includes(run.token))],
      ["合言葉は7つとも別々の bot に渡った", new Set(all.map((run) => run.token)).size === 7],
      ["作業の置き場は7体とも別々", new Set(workDirs).size === 7],
      ["置き場は <space>/work/<名前>/<呼び出しのID>", all.every((run) => run.dir.startsWith(join(server.home, "space", "work", run.botId) + "/"))],
      ["同時に書いた同名5体の追記が、共有の記憶に全部残った", new Set(remembered).size === 5],
      ["共有の記憶の読み書きのほかに、会話の記録に相手の会話の合言葉が無い", !withoutMemory(eventsA).includes("BRAVO-") && !withoutMemory(eventsB).includes("ALFA-")],
      ["2つの1通とも done", [eventsA, eventsB].every((events) => { const last = finishOf(events); return last?.kind === "run_finished" && last.status === "done"; })],
    ];
    for (const [name, ok] of checks) console.log(`${ok ? "OK" : "NG"}: ${name}`);
    return checks.every(([, ok]) => ok) ? 0 : 1;
  },
  { COS_MODEL: process.env.COS_MODEL ?? "sonnet", COS_MAX_BOTS: "16" },
);
process.exit(exitCode);
