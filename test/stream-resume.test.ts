import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventBody } from "../src/shared/protocol.ts";
import { EventLog } from "../src/server/events.ts";
import { sse } from "../src/server/sse.ts";
import { ConversationStore } from "../src/web/model/store.ts";

// 本物の sse() の応答を、ブラウザの EventSource と同じように読む。
class PipedSource {
  static readonly CLOSED = 2;
  static log: EventLog;
  static live: PipedSource;
  readyState = 0;
  onopen?: () => void;
  onerror?: () => void;
  onmessage?: (message: { data: string; lastEventId: string }) => void;
  private readonly listeners = new Map<string, (message: { data: string }) => void>();
  private readonly abort = new AbortController();

  constructor(url: string) {
    PipedSource.live = this;
    const after = new URL(url, "http://x").searchParams.get("after")!;
    const response = sse(PipedSource.log, after, this.abort.signal, true, true);
    void this.read(response.body!.getReader());
  }

  addEventListener(kind: string, listener: (message: { data: string }) => void): void {
    this.listeners.set(kind, listener);
  }

  close(): void {
    this.readyState = PipedSource.CLOSED;
    this.abort.abort();
  }

  private async read(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let rest = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done || this.readyState === PipedSource.CLOSED) return;
      const blocks = (rest + decoder.decode(value, { stream: true })).split("\n\n");
      rest = blocks.pop()!;
      for (const block of blocks) this.dispatch(block);
    }
  }

  private dispatch(block: string): void {
    const field = (name: string) => block.split("\n").find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
    const data = field("data");
    const kind = field("event");
    if (this.readyState === 0) {
      this.readyState = 1;
      this.onopen?.();
    }
    if (kind) this.listeners.get(kind)?.({ data: data ?? "" });
    else if (data) this.onmessage?.({ data, lastEventId: field("id") ?? "" });
  }
}

const original = { EventSource: globalThis.EventSource, fetch: globalThis.fetch };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cos-resume-"));
  Object.assign(globalThis, { EventSource: PipedSource, fetch: () => Promise.resolve(Response.json({ id: "c-1", replying: true })) });
});
afterEach(() => {
  Object.assign(globalThis, original);
  rmSync(dir, { recursive: true, force: true });
});

const delta = (text: string, jobId?: string): EventBody => ({ kind: "text_delta", delta: text, ...(jobId ? { jobId } : {}) });

const reply: EventBody[] = [
  { kind: "user", text: "頼む" },
  { kind: "run_started", profile: "p", agents: [] },
  delta("前半。"),
  delta("中ほど。"),
  { kind: "text", text: "前半。中ほど。" },
  { kind: "job_started", jobId: "a", botId: "implementer", description: "直す", prompt: "直して", detached: true },
  delta("調べて", "a"),
  delta("次の", ""),
  delta("いる。", "a"),
  delta("返事。"),
  { kind: "text", jobId: "a", text: "調べている。" },
  delta("直して", "a"),
  { kind: "job_finished", jobId: "a", botId: "implementer", status: "done", reply: "直した" },
  delta("終わり。"),
  { kind: "text", text: "次の返事。終わり。" },
  { kind: "run_finished", status: "done", durationMs: 1 },
  { kind: "user", text: "もう1つ" },
  delta("止められる"),
  { kind: "run_finished", status: "aborted", durationMs: 1 },
];

function emit(log: EventLog, body: EventBody): void {
  if (body.kind === "text_delta") log.emitTransient(body);
  else log.append(body, "2026-12-28T00:00:00.000Z");
}

// 流れを読み切ってから、画面の間引きを進める。混んだ機械でも結果が変わらないように、実時間では待たない。
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await new Promise((done) => setImmediate(done));
  jest.advanceTimersByTime(50);
}

async function watch(name: string, cutAt?: number, missed = 0) {
  jest.useFakeTimers();
  PipedSource.log = new EventLog(join(dir, `${name}.jsonl`));
  const store = new ConversationStore("c-1");
  store.start();
  const seen: unknown[] = [];
  for (const [index, body] of reply.entries()) {
    if (index === cutAt) {
      await settle();
      PipedSource.live.close();
      PipedSource.live.onerror?.();
      store.stop();
    }
    if (cutAt !== undefined && index === cutAt + missed) store.start();
    emit(PipedSource.log, body);
    if (cutAt === undefined || index >= cutAt + missed) {
      await settle();
      seen[index] = store.getSnapshot().timeline.items;
    }
  }
  store.stop();
  jest.useRealTimers();
  return seen;
}

describe("つなぎ直し", () => {
  test("返事のどこで切れても、つなぎ直した直後から、切れなかった画面と同じ中身になる", async () => {
    const unbroken = await watch("unbroken");
    for (let cutAt = 2; cutAt < reply.length; cutAt++) {
      for (const missed of [0, 2]) {
        if (cutAt + missed >= reply.length) continue;
        const resumed = await watch(`cut-${cutAt}-${missed}`, cutAt, missed);
        resumed.forEach((items, index) => expect({ cutAt, missed, index, items }).toEqual({ cutAt, missed, index, items: unbroken[index] }));
      }
    }
  }, 60_000);

  test("つないだ直後に、生存の知らせと、途中までの本文を送る", async () => {
    const log = new EventLog(join(dir, "first.jsonl"));
    emit(log, reply[0]!);
    emit(log, delta("前半。"));
    const abort = new AbortController();
    const reader = sse(log, "0", abort.signal, false, false).body!.getReader();
    let text = "";
    while (!text.includes("前半。\"}]")) text += new TextDecoder().decode((await reader.read()).value);
    abort.abort();
    expect(text).toContain("event: ping\ndata: 3000\n\n");
    expect(text).toContain('event: drafts\ndata: [{"text":"前半。"}]\n\n');
  });
});
