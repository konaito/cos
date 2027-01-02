import type { LogEvent, RetrySource } from "../shared/protocol.ts";
import { TERMINAL } from "./replay.ts";

export type Retryable = RetrySource & { seq: number };

type Finished = Extract<LogEvent, { kind: "run_finished" }>;

const ends = (event: LogEvent): event is Finished => event.kind === "run_finished" && !event.notice;
const starts = (event: LogEvent) => event.kind === "run_started" || ((event.kind === "user" || event.kind === "notices") && !event.during);

// いちばん後の返事がエラーで終わっていて、その後に次の返事が始まっていなければ、やり直せる。
export function retryableOf(events: readonly LogEvent[]): Retryable | undefined {
  const at = events.findLastIndex(ends);
  const end = events[at] as Finished | undefined;
  if (!end || end.status !== "error" || end.interrupted || end.paused || events.slice(at + 1).some(starts)) return undefined;
  const run = events.slice(events.slice(0, at).findLastIndex(ends) + 1, at);
  const started = run.findLast((event) => event.kind === "run_started");
  if (started?.profile === TERMINAL) return undefined;
  return { seq: end.seq, ...(end.retry ?? guessed(run, started, end)) };
}

// retry を残す前の記録。持ち主の文から始まった返事でなければ、持ち主の文は届いていないと見なす。
function guessed(run: LogEvent[], started: Extract<LogEvent, { kind: "run_started" }> | undefined, { carried = [] }: Finished): RetrySource {
  const asked = run.find((event) => event.kind === "user" && !event.during);
  const unread = asked?.kind === "user" ? carried.some(({ text }) => text === asked.text) : carried.length > 0;
  return { byOwner: asked !== undefined, read: started !== undefined && !unread, ...(started && started.sessionId === undefined ? { provider: started.profile } : {}) };
}
