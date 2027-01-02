import { attachedOf, type LogEvent, type PersistedBody, type Said, type SentFile } from "../shared/protocol.ts";

type Finished = Omit<Extract<PersistedBody, { kind: "run_finished" }>, "kind">;

// Claude Code の記録に無いので、会話の JSON に残す物。
export type KeptRun = Finished & {
  startedAt: string;
  endedAt: string;
  // Claude Code が始まる前に終わった1通の文。始まっていれば、文は記録の側にある。
  ask?: string;
  askImages?: string[];
  askFiles?: SentFile[];
  profile?: string;
  model?: string;
  agents?: string[];
};
type KeptLetter = Said & { messageId: string; at: string };
export type Kept = { runs: KeptRun[]; waiting: KeptLetter[] };

export function keptOf(events: Iterable<LogEvent>): Kept {
  const runs: KeptRun[] = [];
  const waiting = new Map<string, KeptLetter>();
  let open: { startedAt: string; ask?: string; askImages?: string[]; askFiles?: SentFile[]; started?: Extract<LogEvent, { kind: "run_started" }> } | undefined;
  for (const event of events) {
    switch (event.kind) {
      case "user_queued":
        waiting.set(event.messageId, { messageId: event.messageId, text: event.text, ...attachedOf(event), at: event.at });
        break;
      case "user_canceled":
        waiting.delete(event.messageId);
        break;
      case "user":
        if (event.messageId) waiting.delete(event.messageId);
        if (!event.during) open = { startedAt: event.at, ask: event.text, askImages: event.images, askFiles: event.files };
        break;
      case "notices":
        if (!event.during) open = { startedAt: event.at };
        break;
      case "run_started":
        open = { ...(open ?? { startedAt: event.at }), started: event };
        break;
      case "run_finished": {
        const { status, interrupted, paused, detail, limit, turns, usage, durationMs, held, carried, notice, retry, at } = event;
        const started = open?.started;
        runs.push({
          startedAt: open?.startedAt ?? at,
          endedAt: at,
          ...(started ? { profile: started.profile, model: started.model, agents: started.agents } : open?.ask === undefined ? {} : { ask: open.ask, askImages: open.askImages, askFiles: open.askFiles }),
          status,
          interrupted,
          paused,
          detail,
          limit,
          turns,
          usage,
          durationMs,
          held,
          carried,
          notice,
          retry,
        });
        open = undefined;
        break;
      }
      default:
        break;
    }
  }
  return { runs, waiting: [...waiting.values()] };
}
