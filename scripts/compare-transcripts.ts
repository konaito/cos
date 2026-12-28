// 会話の画面の控えと、Claude Code の記録から作り直した物を比べる。読むだけで、本文は出さない。
// bun run scripts/compare-transcripts.ts <控えのディレクトリ> <CoS の作業場所>
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { LogEvent, PersistedBody } from "../src/shared/protocol.ts";
import { keptOf } from "../src/server/kept.ts";
import { replaySession } from "../src/server/replay.ts";
import { findSession, readSession } from "../src/server/transcript.ts";

const [dir, space] = process.argv.slice(2);
if (!dir || !space) throw new Error("使い方: compare-transcripts.ts <控えのディレクトリ> <CoS の作業場所>");

// 所要時間は計る場所が違うので、値ではなく差で見る。
const TIMING = new Set(["durationMs", "seq", "at"]);
const clean = (event: PersistedBody) => JSON.stringify(event, (key, value: unknown) => (TIMING.has(key) ? undefined : value));
const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const keyOf = (event: PersistedBody): string => {
  if (event.kind === "job_started" || event.kind === "job_finished") return `${event.kind} ${event.jobId}`;
  if (event.kind === "tool_call" || event.kind === "tool_result") return `${event.kind} ${event.id}`;
  return `${event.kind}${"jobId" in event && event.jobId ? ` ${event.jobId}` : ""} ${clean(event)}`;
};
const take = (map: Map<string, PersistedBody[]>, key: string) => map.get(key)?.shift();

let different = 0;
let unknown = 0;
for (const file of readdirSync(dir).filter((name) => name.endsWith(".json")).sort()) {
  const { sessionId } = JSON.parse(readFileSync(join(dir, file), "utf8")) as { sessionId?: string };
  const log = readFileSync(join(dir, `${file}l`), "utf8").trim().split("\n").map((line) => JSON.parse(line) as LogEvent);
  if (!sessionId) {
    console.log(`${file}: sessionId が無い`);
    continue;
  }
  const found = findSession(sessionId);
  if (found.state !== "present") throw new Error(`${file}: ${JSON.stringify(found)}`);
  const before = digest(found.path);
  const started = performance.now();
  const loaded = await readSession(sessionId, space);
  if (loaded.state !== "present") throw new Error(`${file}: ${JSON.stringify(loaded)}`);
  const replay = replaySession(loaded.transcript, { runs: keptOf(log).runs });
  const ms = Math.round(performance.now() - started);
  if (digest(found.path) !== before) throw new Error(`${file}: 記録が変わった`);

  const rebuilt = new Map<string, PersistedBody[]>();
  for (const { body } of replay.events) rebuilt.set(keyOf(body), [...(rebuilt.get(keyOf(body)) ?? []), body]);
  const lost: string[] = [];
  const changed: string[] = [];
  for (const { seq, at, ...event } of log) {
    const body = event as PersistedBody;
    const match = take(rebuilt, keyOf(body));
    if (!match) lost.push(`#${seq} ${body.kind}${"jobId" in body && body.jobId ? "（botの中）" : ""}${"text" in body ? ` ${body.text.length}字` : ""}`);
    else if (clean(match) !== clean(body)) {
      const fields = Object.keys({ ...match, ...body }).filter((key) => !TIMING.has(key) && JSON.stringify((match as Record<string, unknown>)[key]) !== JSON.stringify((body as Record<string, unknown>)[key]));
      changed.push(`#${seq} ${body.kind}: ${fields.join("、")}`);
    }
  }
  const added = [...rebuilt.values()].flat().map((body) => `${body.kind}${"text" in body ? ` ${body.text.length}字` : ""}`);
  const order = (events: PersistedBody[]) => events.filter((event) => !("jobId" in event) || !event.jobId).map((event) => event.kind).join();
  const sameOrder = order(log) === order(replay.events.map(({ body }) => body));
  const skipped = Object.entries(replay.skipped);
  unknown += skipped.length;
  if (lost.length + changed.length + added.length > 0 || !sameOrder) different++;
  console.log(`${file}: 控え${log.length}件、作り直し${replay.events.length}件、${ms}ms。無い${lost.length}、違う${changed.length}、増えた${added.length}、CoSの並び${sameOrder ? "同じ" : "違う"}`);
  for (const line of [...lost.map((item) => `  無い ${item}`), ...changed.map((item) => `  違う ${item}`), ...added.map((item) => `  増えた ${item}`), ...skipped.map(([what, n]) => `  知らない形 ${what} ${n}件`)]) console.log(line);
}
console.log(`違いのある会話 ${different}件、知らない形 ${unknown}種類`);
if (unknown > 0) process.exit(1);
