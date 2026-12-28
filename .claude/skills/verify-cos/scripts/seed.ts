import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MessageReducer } from "../../../../src/server/reducer.ts";
import type { EventBody, LimitInfo, LogEvent, RunStatus } from "../../../../src/shared/protocol.ts";

type Timed = { body: EventBody; t: number };
type Seed = { id: string; title: string; lastStatus?: RunStatus; events: LogEvent[] };

const BASE = Date.parse("2026-12-26T18:00:00.000Z");
const AGENTS = ["char-counter", "cos", "reverser"];

function replay(fixturesDir: string, name: string): { events: Timed[]; reducer: MessageReducer; endedAt: number } {
  let clock = 0;
  const reducer = new MessageReducer(() => clock);
  const events: Timed[] = [];
  for (const line of readFileSync(join(fixturesDir, name), "utf8").trim().split("\n")) {
    const { t, ...message } = JSON.parse(line) as { t: number } & Record<string, unknown>;
    clock = t;
    const reduced = reducer.handle(message as unknown as SDKMessage);
    for (const body of reduced.events) events.push({ body, t });
    if (reduced.stop) break;
  }
  return { events, reducer, endedAt: clock };
}

function conversation(index: number, id: string, text: string, timed: Timed[], lastStatus?: RunStatus): Seed {
  const start = BASE + index * 600_000;
  let seq = 0;
  const events: LogEvent[] = [
    { kind: "user", text, seq: ++seq, at: new Date(start).toISOString() },
    ...timed
      .filter((event) => event.body.kind !== "text_delta")
      .map((event) => ({ ...event.body, seq: ++seq, at: new Date(start + event.t).toISOString() }) as LogEvent),
  ];
  return { id, title: text.slice(0, 40), lastStatus, events };
}

const started = (t: number): Timed => ({
  t,
  body: { kind: "run_started", profile: "seed", model: "claude-haiku-5-5", sessionId: "seed-session", agents: AGENTS },
});

function finished(t: number, status: RunStatus, extra: { detail?: string; limit?: LimitInfo; turns?: number } = {}): Timed {
  return { t, body: { kind: "run_finished", status, durationMs: t, ...extra } };
}

function cutBeforeFirstJobFinish(events: Timed[]): Timed[] {
  const index = events.findIndex((event) => event.body.kind === "job_finished");
  if (index < 0) throw new Error("fixture に job_finished が無い");
  return events.slice(0, index);
}

function stoppedMidway(fixturesDir: string, status: RunStatus, detail: string): Timed[] {
  const messages = readFileSync(join(fixturesDir, "sdk-two-bots.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { t: number } & Record<string, unknown>);
  const probe = new MessageReducer(() => 0);
  const firstFinish = messages.findIndex(({ t: _t, ...message }) =>
    probe.handle(message as unknown as SDKMessage).events.some((body) => body.kind === "job_finished"),
  );
  if (firstFinish < 0) throw new Error("sdk-two-bots.jsonl に job_finished が無い");

  let clock = 0;
  const reducer = new MessageReducer(() => clock);
  const events: Timed[] = [];
  for (const { t, ...message } of messages.slice(0, firstFinish)) {
    clock = t;
    for (const body of reducer.handle(message as unknown as SDKMessage).events) events.push({ body, t });
  }
  const end = clock + 500;
  clock = end;
  const closed = reducer.closeOpenJobs(status, detail);
  if (closed.filter((body) => body.kind === "job_finished").length < 2) throw new Error("同時に開いている委譲が2件に足りない");
  for (const body of closed) events.push({ body, t: end });
  return [started(900), ...events, finished(end + 10, status, { detail })];
}

export function buildSeeds(fixturesDir: string): Seed[] {
  const twoBots = replay(fixturesDir, "sdk-two-bots.jsonl");
  const denied = replay(fixturesDir, "sdk-agent-denied.jsonl");
  const limited = replay(fixturesDir, "sdk-usage-limit.jsonl").reducer.outcome;
  if (limited?.status !== "usage_limit") throw new Error("sdk-usage-limit.jsonl が usage_limit にならなかった");

  return [
    conversation(
      0,
      "c-seed-two-bots",
      "「こんにちは世界」の文字数と、abcdef の逆順を、それぞれ調べて",
      [started(1000), ...twoBots.events, finished(twoBots.endedAt, "done", { turns: twoBots.reducer.outcome?.turns })],
      "done",
    ),
    conversation(
      1,
      "c-seed-denied",
      "「こんにちは世界」の文字数を数えて",
      [started(2000), ...denied.events, finished(denied.endedAt, "done", { turns: denied.reducer.outcome?.turns })],
      "done",
    ),
    conversation(
      2,
      "c-seed-usage-limit",
      "古い PC で使える軽い Linux を調べて",
      [started(700), finished(1200, "usage_limit", { detail: limited.detail, limit: limited.limit })],
      "usage_limit",
    ),
    conversation(
      3,
      "c-seed-timeout",
      "時間切れで止まる依頼",
      stoppedMidway(fixturesDir, "timeout", "時間の上限（30分）に達したので止めた"),
      "timeout",
    ),
    conversation(
      4,
      "c-seed-max-turns",
      "ターン数の上限で止まる依頼",
      [
        started(800),
        { t: 1500, body: { kind: "text", text: "途中まで進めた。" } },
        finished(9000, "max_turns", { detail: "ターン数の上限（40）に達した", turns: 40 }),
      ],
      "max_turns",
    ),
    conversation(
      5,
      "c-seed-error",
      "エラーで止まる依頼",
      [
        started(800),
        finished(1400, "error", {
          detail: "結果が届かないまま終わった\nError: Claude Code process exited with code 1\n  at ProcessTransport.readMessages",
        }),
      ],
      "error",
    ),
    conversation(6, "c-seed-aborted", "途中で止める依頼", stoppedMidway(fixturesDir, "aborted", "止められた"), "aborted"),
    conversation(7, "c-seed-interrupted", "サーバーが途中で落ちた依頼", [started(900), ...cutBeforeFirstJobFinish(twoBots.events)]),
    conversation(
      8,
      "c-seed-plain",
      "ありがとう、助かった",
      [started(900), { t: 1900, body: { kind: "text", text: "どういたしまして。また何かあれば言って。" } }, finished(2400, "done", { turns: 1 })],
      "done",
    ),
  ];
}

export function writeSeed(home: string, seed: Seed): void {
  const dir = join(home, "conversations");
  mkdirSync(dir, { recursive: true });
  const first = seed.events[0]!;
  const last = seed.events.at(-1)!;
  writeFileSync(join(dir, `${seed.id}.jsonl`), `${seed.events.map((event) => JSON.stringify(event)).join("\n")}\n`);
  writeFileSync(
    join(dir, `${seed.id}.json`),
    JSON.stringify({ id: seed.id, title: seed.title, createdAt: first.at, updatedAt: last.at, lastStatus: seed.lastStatus }, null, 2),
  );
}

function copyRecords(from: string, home: string): number {
  const conversations = join(from, "conversations");
  if (!existsSync(conversations)) return 0;
  const files = readdirSync(conversations).filter((file) => file.endsWith(".json") || file.endsWith(".jsonl"));
  mkdirSync(join(home, "conversations"), { recursive: true });
  for (const file of files) cpSync(join(conversations, file), join(home, "conversations", file));
  for (const scope of ["agent-memory", "agent-memory-local"]) {
    const memory = join(from, "space", ".claude", scope);
    if (existsSync(memory)) cpSync(memory, join(home, "space", ".claude", scope), { recursive: true });
  }
  return files.filter((file) => file.endsWith(".json")).length;
}

export type SeedResult = { seeded: string[]; copied: number };

export function seedHome(options: { home: string; fixturesDir: string; records?: string }): SeedResult {
  mkdirSync(join(options.home, "space"), { recursive: true });
  const copied = options.records ? copyRecords(options.records, options.home) : 0;
  const seeds = buildSeeds(options.fixturesDir);
  for (const seed of seeds) writeSeed(options.home, seed);

  const counter = join(options.home, "space", ".claude", "agent-memory", "char-counter");
  mkdirSync(counter, { recursive: true });
  writeFileSync(join(counter, "MEMORY.md"), "- [数えた文字列](counted.md) — 検証用の記憶\n");
  writeFileSync(join(counter, "counted.md"), "「こんにちは世界」は7文字（検証用の seed が書いた）\n");
  const reverser = join(options.home, "space", ".claude", "agent-memory-local", "reverser");
  mkdirSync(reverser, { recursive: true });
  writeFileSync(join(reverser, "MEMORY.md"), "- abcdef → fedcba（検証用の seed が書いた）\n");

  return { seeded: seeds.map((seed) => seed.id), copied };
}
