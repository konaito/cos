import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Draft, EventBody, LogEvent, Notice, PersistedBody, StreamEvent, TransientKind } from "../shared/protocol.ts";

type Listener = (event: StreamEvent) => void;
export type TimedEvent = { at: string; body: PersistedBody };

const lineOf = (event: LogEvent) => `${JSON.stringify(event)}\n`;

function parse(text: string): { events: LogEvent[]; whole: boolean } {
  const events: LogEvent[] = [];
  let whole = text === "" || text.endsWith("\n");
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      const event = JSON.parse(line) as LogEvent | null;
      // JSON としては読めても、出来事の形でない行は捨てる。
      if (typeof event?.kind !== "string") {
        whole = false;
        continue;
      }
      if (event.seq !== events.length + 1) whole = false;
      events.push(event);
    } catch {
      whole = false;
    }
  }
  return { events, whole };
}

// 持ち主に見せる知らせ。返事の途中に足すと、その返事がそこで終わって見えるので、終わるまで持っておく。
type Waiting = { detail: string; notice: Notice };
const waitingNotices = new WeakMap<EventLog, Waiting[]>();

const queue = (log: EventLog, waiting: Waiting) => waitingNotices.set(log, [...(waitingNotices.get(log) ?? []), waiting]);

export function warn(log: EventLog, detail: string, notice: Notice = { of: "other" }): void {
  queue(log, { detail, notice });
  log.flushNotices();
}

export function opens(event: PersistedBody, open: boolean): boolean {
  if (event.kind === "run_finished") return false;
  if (event.kind === "run_started") return true;
  return (event.kind === "user" || event.kind === "notices") && !event.during ? true : open;
}

// 本文が確定する出来事と、返事や bot が終わる出来事で、書きかけが要らなくなる相手。CoS の分は鍵が空。
function settledDraft(event: PersistedBody): string | undefined {
  if (event.kind === "text") return event.jobId ?? "";
  if (event.kind === "job_finished") return event.jobId;
  if (event.kind === "run_finished") return "";
  return (event.kind === "user" || event.kind === "notices") && !event.during ? "" : undefined;
}

// 画面に速く出すための控え。会話の正本は Claude Code の記録で、控えは消えても作り直せる。
export class EventLog {
  private events: LogEvent[];
  private listeners = new Set<Listener>();
  // 途中の行が欠けたか、読めない行がある。
  damaged: boolean;
  // ファイルの最後の行が書きかけ。そのまま足すと、次の1件も読めなくなる。
  private torn: boolean;
  // ディスクに書けていない最初の出来事の番号。あれば、次に書くときに、覚えている分から全部書き直す。
  private behindFrom?: number;
  // ファイルに、覚えていない行がある。書き直す前に元を残す。
  private unread: boolean;
  private open = false;
  // 流れている途中の本文。あとからつないだ画面にも、始めから見せる。
  private writing = new Map<string, string>();
  // 出来事が足されるか入れ替わるたびに進む。控えから計算した物を、使い回せるかの見分けに使う。
  revision = 0;

  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    const { events, whole } = parse(text);
    this.events = events;
    this.damaged = !whole;
    this.unread = !whole;
    this.torn = text !== "" && !text.endsWith("\n");
    for (const event of events) this.open = opens(event, this.open);
  }

  // ディスクに書けなくても投げない。投げると、返事や bot の終わりが書けないまま、サーバーごと落ちる。
  append(body: PersistedBody, at = new Date().toISOString()): LogEvent {
    const event = { ...body, seq: (this.events.at(-1)?.seq ?? 0) + 1, at } as LogEvent;
    this.events.push(event);
    this.revision++;
    this.open = opens(body, this.open);
    const settled = settledDraft(body);
    if (settled !== undefined) this.writing.delete(settled);
    this.persist(event);
    this.notify(event);
    this.flushNotices();
    return event;
  }

  flushNotices(): void {
    const notices = waitingNotices.get(this);
    if (this.open || !notices) return;
    waitingNotices.delete(this);
    for (const { detail, notice } of notices) this.append({ kind: "run_finished", status: "error", detail, durationMs: 0, notice });
  }

  get unwrittenFrom(): number | undefined {
    return this.behindFrom;
  }

  private persist(event: LogEvent): void {
    try {
      // 動いている間に控えが消されたときと、前に書けなかったときは、覚えている分から書き直す。
      if (this.behindFrom !== undefined || (this.events.length > 1 && !existsSync(this.path))) this.rewrite();
      else appendFileSync(this.path, `${this.torn ? "\n" : ""}${lineOf(event)}`);
      this.torn = false;
      this.behindFrom = undefined;
    } catch (error) {
      console.error(`会話の控え ${this.path} に書けない: ${String(error)}`);
      if (this.behindFrom !== undefined) return;
      this.behindFrom = event.seq;
      queue(this, {
        detail: `会話の保存データをディスクに書けませんでした（${(error as { code?: string }).code ?? String(error)}）。空き容量や権限を直すと、次の書き込みで書き直します。それより前にサーバーを停止すると、この間の表示は欠けることがあります`,
        notice: { of: "log" },
      });
    }
  }

  private rewrite(): void {
    const fresh = `${this.path}.new`;
    writeFileSync(fresh, this.events.map(lineOf).join(""));
    if (this.unread && existsSync(this.path)) linkSync(this.path, `${this.path}.damaged-${Date.now()}`);
    renameSync(fresh, this.path);
    this.unread = false;
  }

  // 欠けた控えは名前を変えて残す。
  replace(events: TimedEvent[]): void {
    const next = events.map(({ at, body }, index) => ({ ...body, seq: index + 1, at }) as LogEvent);
    const fresh = `${this.path}.new`;
    writeFileSync(fresh, next.map(lineOf).join(""));
    if (existsSync(this.path) && readFileSync(this.path, "utf8") !== "") renameSync(this.path, `${this.path}.damaged-${Date.now()}`);
    renameSync(fresh, this.path);
    this.events = next;
    this.revision++;
    this.damaged = false;
    this.unread = false;
    this.torn = false;
    this.behindFrom = undefined;
    this.open = false;
    for (const event of next) this.open = opens(event, this.open);
    // 作り直す前からつないでいる画面に、足りない分を届ける。
    for (const event of next) this.notify(event);
    this.flushNotices();
  }

  emitTransient(body: Extract<EventBody, { kind: TransientKind }>): void {
    const key = body.jobId ?? "";
    this.writing.set(key, (this.writing.get(key) ?? "") + body.delta);
    this.notify({ ...body, seq: null });
  }

  drafts(): Draft[] {
    return [...this.writing].map(([jobId, text]) => ({ ...(jobId ? { jobId } : {}), text }));
  }

  read(afterSeq = 0): LogEvent[] {
    return this.events.filter((event) => event.seq > afterSeq);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // 画面1つへの送信の失敗で、返事や bot を止めない。
  private notify(event: StreamEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.listeners.delete(listener);
        console.error(`出来事を画面に送れなかった: ${String(error)}`);
      }
    }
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
