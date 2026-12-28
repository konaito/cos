import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { EventBody, LogEvent, StreamEvent, TransientKind } from "../shared/protocol.ts";

type Listener = (event: StreamEvent) => void;

export class EventLog {
  private events: LogEvent[];
  private listeners = new Set<Listener>();

  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.events = existsSync(path)
      ? readFileSync(path, "utf8")
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as LogEvent)
      : [];
  }

  append(body: Exclude<EventBody, { kind: TransientKind }>): LogEvent {
    const event = { ...body, seq: this.events.length + 1, at: new Date().toISOString() } as LogEvent;
    appendFileSync(this.path, JSON.stringify(event) + "\n");
    this.events.push(event);
    this.notify(event);
    return event;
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
