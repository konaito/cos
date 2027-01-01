import { BEAT, DRAFTS, PING, REPLAY_ENDED, REPLAY_STARTED, type StreamEvent } from "../shared/protocol.ts";
import { briefEvent } from "./brief.ts";
import type { EventLog } from "./events.ts";

const BEAT_MS = 1000;
const BEATS_PER_PING = 3;

// SSE の id は「番号:時刻」。控えが作り直されたり欠けたりすると、同じ番号が別の出来事を指すので、時刻でも確かめる。
function resumeFrom(log: EventLog, cursor: string): number {
  const colon = cursor.indexOf(":");
  const seq = Number(colon < 0 ? cursor : cursor.slice(0, colon));
  if (!Number.isInteger(seq) || seq <= 0) return 0;
  const [found] = log.read(seq - 1);
  if (found?.seq === seq) return colon < 0 || found.at === cursor.slice(colon + 1) ? seq : 0;
  return seq === log.read().at(-1)?.seq ? seq : 0;
}

export function sse(log: EventLog, cursor: string, signal: AbortSignal, brief: boolean, slept: boolean): Response {
  const after = resumeFrom(log, cursor);
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (text: string) => controller.enqueue(encoder.encode(text));
      const send = (event: StreamEvent) => {
        if (event.kind === "job_slept" && !slept) return;
        const id = event.seq === null ? "" : `id: ${event.seq}:${event.at}\n`;
        write(`${id}data: ${JSON.stringify(brief ? briefEvent(event) : event)}\n\n`);
      };
      // Bun は最初のチャンクまで応答のヘッダを送らないので、記録が空の会話でもすぐ1行書く
      write(": open\n\n");
      const tell = (kind: string, everyMs: number) => write(`event: ${kind}\ndata: ${everyMs}\n\n`);
      tell(PING, BEAT_MS * BEATS_PER_PING);
      tell(BEAT, BEAT_MS);
      // 過去の分が何回に分かれて届いても、画面が途中を出さずに待てるよう、始まりと終わりを知らせる。
      if (brief) write(`event: ${REPLAY_STARTED}\ndata: {}\n\n`);
      // 始めから流すときは、画面が前に持っていた分を捨てさせる。
      if (after === 0) write("event: reset\ndata: {}\n\n");
      let lastSeq = after;
      const unsubscribe = log.subscribe((event) => {
        if (event.seq !== null) {
          if (event.seq <= lastSeq) return;
          lastSeq = event.seq;
        }
        send(event);
      });
      for (const event of log.read(after)) {
        if (event.seq <= lastSeq) continue;
        lastSeq = event.seq;
        send(event);
      }
      const drafts = log.drafts();
      if (drafts.length > 0) write(`event: ${DRAFTS}\ndata: ${JSON.stringify(drafts)}\n\n`);
      if (brief) write(`event: ${REPLAY_ENDED}\ndata: {}\n\n`);
      // 閉じた流れに書くと投げる。タイマーの中で投げると、サーバーごと落ちる。
      let beats = 0;
      const heartbeat = setInterval(() => {
        try {
          tell(BEAT, BEAT_MS);
          if (++beats % BEATS_PER_PING === 0) tell(PING, BEAT_MS * BEATS_PER_PING);
        } catch {
          cleanup();
        }
      }, BEAT_MS);
      cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
      };
      signal.addEventListener("abort", () => {
        cleanup();
        try {
          controller.close();
        } catch {
          // 既に閉じている
        }
      });
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
}
