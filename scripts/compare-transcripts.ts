// 会話の画面の控えと、Claude Code の記録から作り直した物を比べる。読むだけで、本文は出さない。
// bun run scripts/compare-transcripts.ts <控えのディレクトリ> <CoS の作業場所>
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { LogEvent, PersistedBody } from "../src/shared/protocol.ts";
import { keptOf } from "../src/server/kept.ts";
import { replaySession } from "../src/server/replay.ts";
import { findSession, readSession } from "../src/server/transcript.ts";

type Saved = { file: string; sessionId?: string; log: LogEvent[] };
type Rebuilt = { replay: ReturnType<typeof replaySession>; ms: number };
type Difference = { lost: string[]; changed: string[]; added: string[]; sameOrder: boolean };

// 所要時間は計る場所が違うので、値ではなく差で見る。
const TIMING = new Set(["durationMs", "seq", "at"]);
const clean = (event: PersistedBody) => JSON.stringify(event, (key, value: unknown) => (TIMING.has(key) ? undefined : value));
const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const keyOf = (event: PersistedBody): string => {
  if (event.kind === "job_started" || event.kind === "job_finished") return `${event.kind} ${event.jobId}`;
  if (event.kind === "tool_call" || event.kind === "tool_result") return `${event.kind} ${event.id}`;
  return `${event.kind}${"jobId" in event && event.jobId ? ` ${event.jobId}` : ""} ${clean(event)}`;
};
const lengthOf = (event: PersistedBody) => ("text" in event ? ` ${event.text.length}字` : "");

function readSaved(dir: string, file: string): Saved {
  const { sessionId } = JSON.parse(readFileSync(join(dir, file), "utf8")) as { sessionId?: string };
  const log = readFileSync(join(dir, `${file}l`), "utf8").trim().split("\n").map((line) => JSON.parse(line) as LogEvent);
  return { file, sessionId, log };
}

async function rebuild(sessionId: string, { file, log }: Saved, space: string): Promise<Rebuilt> {
  const found = findSession(sessionId);
  if (found.state !== "present") throw new Error(`${file}: ${JSON.stringify(found)}`);
  const before = digest(found.path);
  const started = performance.now();
  const loaded = await readSession(sessionId, space);
  if (loaded.state !== "present") throw new Error(`${file}: ${JSON.stringify(loaded)}`);
  const replay = replaySession(loaded.transcript, { runs: keptOf(log).runs });
  const ms = Math.round(performance.now() - started);
  if (digest(found.path) !== before) throw new Error(`${file}: 記録が変わった`);
  return { replay, ms };
}

function changedFields(saved: PersistedBody, rebuilt: PersistedBody): string[] {
  const from: Record<string, unknown> = saved;
  const to: Record<string, unknown> = rebuilt;
  return Object.keys({ ...to, ...from }).filter((key) => !TIMING.has(key) && JSON.stringify(to[key]) !== JSON.stringify(from[key]));
}

const orderOf = (events: PersistedBody[]) => events.filter((event) => !("jobId" in event) || !event.jobId).map((event) => event.kind).join();

function compare(log: LogEvent[], events: PersistedBody[]): Difference {
  const rest = Map.groupBy(events, keyOf);
  const lost: string[] = [];
  const changed: string[] = [];
  for (const { seq, at, ...event } of log) {
    const body = event as PersistedBody;
    // 寝た時間はサーバーが測った物で、Claude Code の記録からは作り直せない。
    if (body.kind === "job_slept") continue;
    const match = rest.get(keyOf(body))?.shift();
    if (!match) lost.push(`#${seq} ${body.kind}${"jobId" in body && body.jobId ? "（botの中）" : ""}${lengthOf(body)}`);
    else if (clean(match) !== clean(body)) changed.push(`#${seq} ${body.kind}: ${changedFields(body, match).join("、")}`);
  }
  const added = [...rest.values()].flat().map((body) => `${body.kind}${lengthOf(body)}`);
  return { lost, changed, added, sameOrder: orderOf(log) === orderOf(events) };
}

function print({ file, log }: Saved, { replay, ms }: Rebuilt, { lost, changed, added, sameOrder }: Difference): void {
  console.log(`${file}: 控え${log.length}件、作り直し${replay.events.length}件、${ms}ms。無い${lost.length}、違う${changed.length}、増えた${added.length}、CoSの並び${sameOrder ? "同じ" : "違う"}`);
  for (const item of lost) console.log(`  無い ${item}`);
  for (const item of changed) console.log(`  違う ${item}`);
  for (const item of added) console.log(`  増えた ${item}`);
  for (const [what, n] of Object.entries(replay.skipped)) console.log(`  知らない形 ${what} ${n}件`);
}

const [dir, space] = process.argv.slice(2);
if (!dir || !space) throw new Error("使い方: compare-transcripts.ts <控えのディレクトリ> <CoS の作業場所>");

let different = 0;
let unknown = 0;
for (const file of readdirSync(dir).filter((name) => name.endsWith(".json")).sort()) {
  const saved = readSaved(dir, file);
  if (!saved.sessionId) {
    console.log(`${file}: sessionId が無い`);
    continue;
  }
  const rebuilt = await rebuild(saved.sessionId, saved, space);
  const difference = compare(saved.log, rebuilt.replay.events.map(({ body }) => body));
  unknown += Object.keys(rebuilt.replay.skipped).length;
  if (difference.lost.length + difference.changed.length + difference.added.length > 0 || !difference.sameOrder) different++;
  print(saved, rebuilt, difference);
}
console.log(`違いのある会話 ${different}件、知らない形 ${unknown}種類`);
if (unknown > 0) process.exit(1);
