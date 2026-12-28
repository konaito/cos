import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { EventBody, LogEvent, PersistedBody, StreamEvent, TransientKind } from "../shared/protocol.ts";

type Listener = (event: StreamEvent) => void;
export type TimedEvent = { at: string; body: PersistedBody };

const lineOf = (event: LogEvent) => `${JSON.stringify(event)}\n`;

function parse(text: string): { events: LogEvent[]; whole: boolean } {
  const events: LogEvent[] = [];
  let whole = text === "" || text.endsWith("\n");
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      const event = JSON.parse(line) as LogEvent;
      if (event.seq !== events.length + 1) whole = false;
      events.push(event);
    } catch {
      whole = false;
    }
  }
  return { events, whole };
}

// 画面に速く出すための控え。会話の正本は Claude Code の記録で、控えは消えても作り直せる。
export class EventLog {
  private events: LogEvent[];
  private listeners = new Set<Listener>();
  // 途中の行が欠けたか、読めない行がある。
  damaged: boolean;

  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    const { events, whole } = parse(existsSync(path) ? readFileSync(path, "utf8") : "");
    this.events = events;
    this.damaged = !whole;
  }

  append(body: PersistedBody, at = new Date().toISOString()): LogEvent {
    const event = { ...body, seq: this.events.length + 1, at } as LogEvent;
    // 動いている間に控えが消されたら、覚えている分から書き直す。
    if (this.events.length > 0 && !existsSync(this.path)) writeFileSync(this.path, this.events.map(lineOf).join(""));
    appendFileSync(this.path, lineOf(event));
    this.events.push(event);
    this.notify(event);
    return event;
  }

  // 欠けた控えは名前を変えて残す。
  replace(events: TimedEvent[]): void {
    this.events = events.map(({ at, body }, index) => ({ ...body, seq: index + 1, at }) as LogEvent);
    const fresh = `${this.path}.new`;
    writeFileSync(fresh, this.events.map(lineOf).join(""));
    if (existsSync(this.path) && readFileSync(this.path, "utf8") !== "") renameSync(this.path, `${this.path}.damaged-${Date.now()}`);
    renameSync(fresh, this.path);
    this.damaged = false;
  }

  emitTransient(body: Extract<EventBody, { kind: TransientKind }>): void {
    this.notify({ ...body, seq: null });
  }

  read(afterSeq = 0): LogEvent[] {
    return this.events.filter((event) => event.seq > afterSeq);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(event: StreamEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

export class EventLogs {
  private logs = new Map<string, EventLog>();

  open(path: string): EventLog {
    let log = this.logs.get(path);
    if (!log) {
      log = new EventLog(path);
      this.logs.set(path, log);
    }
    return log;
  }
}
