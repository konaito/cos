export const STABLE_MS = 60_000;
export const MAX_CONSECUTIVE_FAILURES = 3;
export const HOUR_MS = 3_600_000;
export const MAX_EXITS_PER_HOUR = 10;
const RETRY_DELAYS_MS = [5_000, 30_000];

export type History = { consecutive: number; exits: number[] };
export type Verdict = { history: History; action: "retry"; delayMs: number } | { history: History; action: "give_up"; reason: string };

export const EMPTY_HISTORY: History = { consecutive: 0, exits: [] };

export function afterExit(history: History, uptimeMs: number, now: number): Verdict {
  const consecutive = uptimeMs >= STABLE_MS ? 1 : history.consecutive + 1;
  const exits = [...history.exits.filter((at) => now - at < HOUR_MS), now];
  const next = { consecutive, exits };
  if (consecutive >= MAX_CONSECUTIVE_FAILURES) return { history: next, action: "give_up", reason: `続けて${consecutive}回、${STABLE_MS / 1000}秒もたずに終わった` };
  if (exits.length >= MAX_EXITS_PER_HOUR) return { history: next, action: "give_up", reason: `1時間に${exits.length}回終わった` };
  return { history: next, action: "retry", delayMs: RETRY_DELAYS_MS[consecutive - 1] ?? 30_000 };
}
