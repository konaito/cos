import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConversationSummary, LogEvent, Notice } from "../shared/protocol.ts";
import { warn, type EventLog, type EventLogs } from "./events.ts";
import type { CrewState } from "./journal.ts";
import type { Seen } from "./records.ts";
import type { Naming } from "./titles.ts";

export type ConversationRecord = Omit<ConversationSummary, "running" | "replying"> & CrewState & { seen?: Seen; damagedAt?: string; naming?: Naming };

export type Head = Pick<ConversationRecord, "id" | "title" | "createdAt" | "updatedAt" | "lastStatus" | "damagedAt">;

const headOfRecord = ({ id, title, createdAt, updatedAt, lastStatus, damagedAt }: ConversationRecord): Head => ({ id, title, createdAt, updatedAt, lastStatus, damagedAt });

export const reasonOf = (error: unknown) => (error as { code?: string }).code ?? String(error);

function recordIn(id: string, text: string): ConversationRecord | undefined {
  try {
    const value = JSON.parse(text) as Partial<ConversationRecord> | null;
    return value?.id === id && typeof value.title === "string" && typeof value.createdAt === "string" && typeof value.updatedAt === "string" ? (value as ConversationRecord) : undefined;
  } catch {
    return undefined;
  }
}

// 会話1つにつき、会話の JSON と画面の控えを1つずつ置く所。読めないとき、書けないときの扱いもここで決める。
export class ConversationStore {
  // ディスクに書けなかった会話の JSON。書けるまで、ここが新しい。
  readonly #unsaved = new Map<string, ConversationRecord>();
  readonly #warned = new Set<string>();
  readonly #heads = new Map<string, { stamp: string; head: Head }>();

  // recordFrom は、壊れた会話の JSON を、画面の控えから作り直す。
  constructor(
    private readonly dir: string,
    private readonly logs: EventLogs,
    private readonly recordFrom: (id: string, events: LogEvent[]) => ConversationRecord,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  ids(): string[] {
    const files = readdirSync(this.dir).filter((file) => file.endsWith(".json"));
    return [...new Set([...files.map((file) => file.slice(0, -".json".length)), ...this.#unsaved.keys()])];
  }

  log(id: string): EventLog {
    return this.logs.open(join(this.dir, `${id}.jsonl`));
  }

  // 会話の JSON を最後に書けた時刻。読めないときは、いちばん古い時刻にする。
  changedAt(id: string): string {
    try {
      return statSync(this.#path(id)).mtime.toISOString();
    } catch {
      return new Date(0).toISOString();
    }
  }

  read(id: string): ConversationRecord | undefined {
    const unsaved = this.#unsaved.get(id);
    if (unsaved) return structuredClone(unsaved);
    const path = this.#path(id);
    if (!existsSync(path)) return undefined;
    // 開けないこと（権限など）は投げる。中身が壊れているときだけ作り直す。
    return recordIn(id, readFileSync(path, "utf8")) ?? this.#restore(id);
  }

  // 一覧と対応待ちは数秒ごとに全部の会話を聞くので、ファイルが変わらない間は読み直さない。
  head(id: string): Head | undefined {
    const unsaved = this.#unsaved.get(id);
    if (unsaved) return headOfRecord(unsaved);
    const stat = statSync(this.#path(id), { throwIfNoEntry: false });
    if (!stat) return undefined;
    const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    const known = this.#heads.get(id);
    if (known?.stamp === stamp) return known.head;
    const record = this.read(id);
    if (!record) return undefined;
    const head = headOfRecord(record);
    this.#heads.set(id, { stamp, head });
    return head;
  }

  // 書きかけを残さないよう、別の名前に書いてから替える。
  write(record: ConversationRecord): void {
    const path = this.#path(record.id);
    writeFileSync(`${path}.new`, JSON.stringify(record, null, 2));
    renameSync(`${path}.new`, path);
    this.#unsaved.delete(record.id);
    // 次に書けなくなったら、もう一度知らせる。
    this.#warned.delete(`${record.id}:unsaved`);
  }

  // 返事や bot の途中の書き込みは、失敗しても投げない。投げると、終わりが書けないまま止まる。
  save(record: ConversationRecord): void {
    try {
      this.write(record);
    } catch (error) {
      this.#unsaved.set(record.id, structuredClone(record));
      this.warnOnce(record.id, `会話の保存データをディスクに書けませんでした（${reasonOf(error)}）。空き容量や権限を直すまでにサーバーを停止すると、続きを頼めなくなることがあります`, error, "unsaved", { of: "record", failedAt: new Date().toISOString() });
    }
  }

  // 同じ失敗を、開くたびに知らせない。
  warnOnce(id: string, detail: string, error?: unknown, key = detail, notice?: Notice): void {
    if (error !== undefined) console.error(`会話 ${id}: ${detail}: ${String(error)}`);
    if (this.#warned.has(`${id}:${key}`)) return;
    this.#warned.add(`${id}:${key}`);
    try {
      warn(this.log(id), detail, notice);
    } catch (failure) {
      console.error(`会話 ${id} に知らせを足せない: ${String(failure)}`);
    }
  }

  #path(id: string): string {
    return join(this.dir, `${id}.json`);
  }

  #restore(id: string): ConversationRecord {
    let events: LogEvent[] = [];
    try {
      events = this.log(id).read();
    } catch (error) {
      console.error(`会話 ${id} の控えも読めない: ${String(error)}`);
    }
    const record = this.recordFrom(id, events);
    const kept = `${this.#path(id)}.damaged-${Date.now()}`;
    // 新しい JSON が書けるまで、元はどかさない。どかしてから書けないと、立て直した後に会話が一覧から消える。
    // コピーではなくリンクなのは、ディスクがいっぱいでも残せるようにするため。
    linkSync(this.#path(id), kept);
    this.save(record);
    this.warnOnce(id, `会話の保存データ（${id}.json）が壊れていたので、画面の保存データから作り直しました。bot の続きと、残っていた issue の担当は引き継げません。壊れたファイルは ${kept} に残しました`);
    return record;
  }
}
