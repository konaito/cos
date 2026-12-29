import type { BotRecord } from "./members.ts";
import type { TimedEvent } from "./events.ts";
import type { Kept } from "./kept.ts";
import { mergeByTime, replayBot, replayBotTerminal, replaySession, type KeepImage } from "./replay.ts";
import { findSession, readSession } from "./transcript.ts";

// 端末で続けた分を、どこまで控えに写したか。セッションごとに持つ。
export type Seen = Record<string, { stamp?: string; until?: string }>;
export type Linked = { sessionId?: string; bots?: BotRecord[]; kept?: Kept; seen?: Seen };

export type Rebuilt = { events: TimedEvent[]; seen: Seen };

// Claude Code の記録と、会話の JSON に残した物から、画面の控えを作り直す。
export async function rebuild(space: string, { sessionId, bots = [], kept }: Linked, keep?: KeepImage): Promise<Rebuilt | "missing" | "unreadable"> {
  const seen: Seen = {};
  const jobs = new Set(bots.map(({ id }) => id));
  const lists: TimedEvent[][] = [];
  if (sessionId !== undefined) {
    const loaded = await readSession(sessionId, space);
    if (loaded.state !== "present") return loaded.state;
    const replay = replaySession(loaded.transcript, { runs: kept?.runs, jobs, keep });
    seen[sessionId] = { until: replay.until };
    lists.push(replay.events);
  } else if (kept) {
    lists.push(replaySession({ sessionId: "", entries: [], subagents: [] }, { runs: kept.runs }).events);
  }
  for (const bot of bots) {
    const loaded = bot.sessionId === undefined ? undefined : await readSession(bot.sessionId, space);
    if (loaded?.state === "unreadable") return "unreadable";
    const replay = replayBot(bot, loaded?.state === "present" ? loaded.transcript : undefined);
    if (bot.sessionId !== undefined) seen[bot.sessionId] = { until: replay.until };
    lists.push(replay.events);
  }
  lists.push((kept?.waiting ?? []).map(({ messageId, text, images, at }) => ({ at, body: { kind: "user_queued", messageId, text, images } })));
  return { events: mergeByTime(lists), seen };
}

export type News = { events: TimedEvent[]; seen: Seen };

// 端末で続けた分のうち、控えにまだ無い物。大きさと更新の時刻が前と同じ記録は読まない。
export async function newsFrom(space: string, { sessionId, bots = [], seen = {} }: Linked, keep?: KeepImage): Promise<News> {
  const next: Seen = {};
  const lists: TimedEvent[][] = [];
  const sources = [...(sessionId === undefined ? [] : [{ id: sessionId, jobId: undefined }]), ...bots.flatMap((bot) => (bot.sessionId === undefined ? [] : [{ id: bot.sessionId, jobId: bot.id }]))];
  for (const { id, jobId } of sources) {
    const found = findSession(id);
    const known = seen[id];
    if (found.state !== "present" || found.stamp === known?.stamp) continue;
    const loaded = await readSession(id, space);
    if (loaded.state !== "present") continue;
    const replay = jobId === undefined ? replaySession(loaded.transcript, { terminalOnly: true, after: known?.until, keep }) : replayBotTerminal(jobId, loaded.transcript, known?.until);
    next[id] = { until: replay.until, ...(replay.held || !loaded.whole ? {} : { stamp: loaded.stamp }) };
    lists.push(replay.events);
  }
  return { events: mergeByTime(lists), seen: next };
}
