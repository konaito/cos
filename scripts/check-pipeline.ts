import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { LogEvent } from "../src/shared/protocol.ts";
import { claudesUnder, finishOf, withTestServer } from "./lib/server.ts";

// 部品3つを1通で頼み、先に出来た部品の検査が、遅い部品を待たずに始まるかを見る。仕事は sleep の作り物。
// 待ち合わせると 35 + 25 = 60秒、流れると 40秒に、bot の起動と返事の時間が足される。
const SCALE = Number(process.env.COS_PIPELINE_SCALE ?? 1);
const PARTS = { A: { make: 5 * SCALE, inspect: 25 * SCALE }, B: { make: 15 * SCALE, inspect: 15 * SCALE }, C: { make: 35 * SCALE, inspect: 5 * SCALE } };

const worker = (name: string, work: string) => `---
name: ${name}
description: line-manager の下で働く、${work}の試験用の bot。渡された秒数だけかけて1つの部品を扱う
tools: Bash
maxTurns: 4
cos-access: write
---

部品の名前と秒数を1つずつ受け取る。Bash で \`echo 始 && sleep <秒数> && echo 終\` を1回だけ実行し、「<部品の名前> の${work}が済んだ。合格。コマンドが最後まで動いたことを出力で確かめた」とだけ返す。
`;

const lead = `---
name: line-manager
description: 部品を作って検査する仕事を丸ごと受け持つ、試験用のマネージャー。部品の依頼に使う
tools: Agent(maker, inspector), mcp__cos__start_bot, mcp__cos__list_bots, mcp__cos__tell_bot, mcp__cos__stop_bot
maxTurns: 30
cos-access: manage
---

渡された部品を、部品ごとに maker に作らせ、出来た部品を inspector に検査させる。部品は互いに独立している。

- 1体には部品を1つだけ渡し、部品の名前と秒数を書く
- 別々の部品の仕事は、1つのメッセージで同時に頼む
- 検査は、その部品が出来てから頼む。ほかの部品が出来るのを待つ必要は無い
- 全部の部品の検査が済んだら「全部済んだ」と返す。報告を聞き直さない
`;

const openWorkers = (events: LogEvent[]) => {
  const finished = new Set(events.flatMap((event) => (event.kind === "job_finished" ? [event.jobId] : [])));
  return events.flatMap((event) => (event.kind === "job_started" && event.botId !== "line-manager" && !finished.has(event.jobId) ? [event.jobId] : []));
};

type Span = { bot: string; part: string; start: number; end: number; status: string };

function spansOf(events: LogEvent[], origin: number): Span[] {
  const at = (event: LogEvent) => Math.round((Date.parse(event.at) - origin) / 100) / 10;
  return events.flatMap((event) => {
    if (event.kind !== "job_started") return [];
    const finished = events.find((other) => other.kind === "job_finished" && other.jobId === event.jobId);
    const part = /\b([ABC])\b/.exec(`${event.description} ${event.prompt}`)?.[1] ?? /[ABC]/.exec(event.prompt)?.[0] ?? "?";
    return [{ bot: event.botId, part, start: at(event), end: finished ? at(finished) : Number.NaN, status: finished?.kind === "job_finished" ? finished.status : "なし" }];
  });
}

const code = await withTestServer(
  "pipeline",
  async (server) => {
    writeFileSync(join(server.agentsDir, "maker.md"), worker("maker", "製作"));
    writeFileSync(join(server.agentsDir, "inspector.md"), worker("inspector", "検査"));
    writeFileSync(join(server.agentsDir, "line-manager.md"), lead);
    const { id } = await server.newConversation();
    const origin = Date.now();
    // 下の bot を待つだけのマネージャーと CoS が、プロセスを残していないかを見る。
    let onlyWorkers = false;
    let watching = true;
    let steady = 0;
    const watch = (async () => {
      while (watching) {
        const [before, claudes, after] = [openWorkers(await server.log(id)), await claudesUnder(server.pid), openWorkers(await server.log(id))];
        // bot の立ち上がりと終わりに重なった偶然の一致を除くため、2体以上で3回続けて同じになったときだけ数える。
        steady = before.length >= 2 && before.join() === after.join() && claudes === before.length ? steady + 1 : 0;
        onlyWorkers ||= steady >= 3;
        await Bun.sleep(1000);
      }
    })();
    const list = Object.entries(PARTS).map(([name, { make, inspect }]) => `部品${name}（製作 ${make}秒、検査 ${inspect}秒）`).join("、");
    const events = await server.send(id, `次の3つの部品を作って、検査まで済ませて。3つは独立。line-manager に1件でまとめて頼んで。${list}`);
    const total = Math.round((Date.now() - origin) / 100) / 10;

    watching = false;
    await watch;
    const spans = spansOf(events, origin);
    const work = spans.filter((span) => span.bot !== "line-manager");
    const most = Math.max(0, ...work.map((span) => work.filter((other) => other.start <= span.start && span.start < other.end).length));
    const find = (bot: string, part: string) => work.find((span) => span.bot === bot && span.part === part);
    const finished = new Set(events.flatMap((event) => (event.kind === "tool_result" && !event.isError && event.output.includes("終") ? [event.id] : [])));
    const sleeps = events.flatMap((event) => (event.kind === "tool_call" && finished.has(event.id) ? [/sleep (\d+)/.exec(String((event.input as { command?: unknown }).command ?? ""))?.[1]] : [])).filter((value) => value !== undefined);
    const expected = Object.values(PARTS).flatMap(({ make, inspect }) => [make, inspect]).map(String);
    const worked = [...sleeps].sort().join() === expected.sort().join();
    const errors = spans.filter((span) => span.status !== "done").length;
    const [inspected, slowest] = [find("inspector", "A"), find("maker", "C")];
    const flowed = inspected !== undefined && slowest !== undefined && inspected.start < slowest.end;
    const last = finishOf(events);
    const status = last?.kind === "run_finished" ? last.status : "なし";

    for (const span of spans) console.log(`${span.bot.padEnd(12)} ${span.part} 始=${span.start} 終=${span.end} ${span.status}`);
    console.log(`全体=${total}秒 同時の最大=${most} エラー=${errors} 決めた秒数の仕事が6つとも起きた=${worked} 返事=${status} 待つだけのマネージャーと CoS のプロセスが0になった=${onlyWorkers}`);
    const out = process.env.COS_PIPELINE_OUT;
    if (out) {
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, JSON.stringify({ total, most, errors, worked, flowed, onlyWorkers, status, spans }, null, 2));
    }
    const ok = flowed && onlyWorkers && worked && errors === 0 && status === "done";
    console.log(`${ok ? "OK" : "NG"}: 部品Aの検査が、部品Cの製作の終わりを${flowed ? "待たずに始まった" : "待って始まった"}`);
    return ok ? 0 : 1;
  },
  { COS_MODEL: process.env.COS_MODEL ?? "sonnet" },
);
process.exit(code);
