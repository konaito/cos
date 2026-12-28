import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LogEvent } from "../src/shared/protocol.ts";
import { finishOf, withTestServer } from "./lib/server.ts";

const LIMIT = 2;
const WORDS = { A: ["ALFA-1", "ALFA-2", "ALFA-3"], B: ["BRAVO-1", "BRAVO-2", "BRAVO-3"] };

const waiter = `---
name: waiter
description: 渡された合言葉1つを記憶に足し、そのまま返す試験用の bot。waiter と名指しされたときに使う
tools: Bash, Read, Write, Edit
memory: project
maxTurns: 8
cos-access: write
---

渡された合言葉を1つ扱う試験用の bot。次の順に動く。

1. Bash を1回だけ実行する。\`echo "S=$(date +%s)"; sleep 6; echo "E=$(date +%s)"\`
2. 記憶の MEMORY.md に \`合言葉 <合言葉>\` の1行を足す
3. 返事は、合言葉だけ
`;

function spansOf(events: LogEvent[]): { start: number; end: number }[] {
  return events.flatMap((event) => {
    const span = event.kind === "tool_result" ? /S=(\d+)\s+E=(\d+)/.exec(event.output) : null;
    return span ? [{ start: Number(span[1]), end: Number(span[2]) }] : [];
  });
}

const most = (spans: { start: number; end: number }[]) => Math.max(0, ...spans.map((at) => spans.filter((span) => span.start <= at.start && at.start < span.end).length));

const exitCode = await withTestServer(
  "queue",
  async (server) => {
    writeFileSync(join(server.agentsDir, "waiter.md"), waiter);
    const logs = await Promise.all(
      Object.values(WORDS).map(async (words) => {
        const conversation = await server.newConversation();
        return server.send(conversation.id, `waiter に合言葉 ${words.join("、")} を1つずつ頼んで。3件は互いに独立なので、1つのメッセージで3体を同時に呼ぶ。返事をそのまま並べて`);
      }),
    );
    const events = logs.flat();
    const started = events.filter((event) => event.kind === "job_started").length;
    const finished = events.flatMap((event) => (event.kind === "job_finished" ? [event] : []));
    const spans = spansOf(events);
    const file = join(server.home, "space", ".claude", "agent-memory", "waiter", "MEMORY.md");
    const memory = existsSync(file) ? readFileSync(file, "utf8") : "";
    const words = Object.values(WORDS).flat();
    console.log(`上限=${LIMIT} 頼んだ数=${words.length} 始まった数=${started} 終わった数=${finished.length} 同時に動いた最大=${most(spans)}`);
    console.log(`記憶に残った合言葉=${JSON.stringify(words.filter((word) => memory.includes(word)))}`);
    const checks: [string, boolean][] = [
      ["上限より多く頼んだ全部が、1回ずつの委譲で done になった", started === words.length && finished.length === words.length && finished.every((event) => event.status === "done")],
      ["2つの会話の合計が上限を超えず、上限までは同時に動いた", spans.length === words.length && most(spans) === LIMIT],
      ["全部の返事が届いた", words.every((word) => finished.some((event) => event.reply.includes(word)))],
      ["全部の追記が記憶に残った", words.every((word) => memory.includes(word))],
      ["2つの1通とも done", logs.every((log) => { const last = finishOf(log); return last?.kind === "run_finished" && last.status === "done"; })],
    ];
    for (const [name, ok] of checks) console.log(`${ok ? "OK" : "NG"}: ${name}`);
    return checks.every(([, ok]) => ok) ? 0 : 1;
  },
  { COS_MAX_BOTS: String(LIMIT) },
);
process.exit(exitCode);
