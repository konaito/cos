// 送っていない入力の文を、会話ごとに残す。ブラウザの保存領域に置くので、読み込み直しても残る。画像は残さない。

// 最後に書き換えてから、この時間が過ぎた下書きは捨てる。
export const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PREFIX = "cos.draft:";

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;
type Entry = { text: string; savedAt: number };

function parse(raw: string | null): Entry | undefined {
  if (raw === null) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<Entry> | null;
    return typeof value?.text === "string" && typeof value.savedAt === "number" ? { text: value.text, savedAt: value.savedAt } : undefined;
  } catch {
    return undefined;
  }
}

// 保存領域は、使えないことも、読み書きで投げることもある。
function attempt<T>(action: () => T): T | undefined {
  try {
    return action();
  } catch {
    return undefined;
  }
}

export class Drafts {
  // 保存領域に書けなかった下書き。読み込み直すまではここに残る。
  private readonly unsaved = new Map<string, Entry>();

  constructor(
    private readonly storage: DraftStorage | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  read(place: string): string {
    const entry = this.unsaved.get(place) ?? parse(attempt(() => this.storage?.getItem(PREFIX + place)) ?? null);
    return entry && !this.expired(entry) ? entry.text : "";
  }

  write(place: string, text: string): void {
    this.unsaved.delete(place);
    if (text === "") {
      this.drop(PREFIX + place);
      return;
    }
    const entry = { text, savedAt: this.now() };
    const stored = attempt(() => {
      this.storage!.setItem(PREFIX + place, JSON.stringify(entry));
      return true;
    });
    if (stored) return;
    // 前の内容が保存領域に残ると、読み込み直したときに古い文が出る。
    this.drop(PREFIX + place);
    this.unsaved.set(place, entry);
  }

  // 期限の切れた下書きと、読めない値を捨てる。
  prune(): void {
    for (const [place, entry] of this.unsaved) if (this.expired(entry)) this.unsaved.delete(place);
    const keys = attempt(() => Array.from({ length: this.storage?.length ?? 0 }, (_, index) => this.storage!.key(index))) ?? [];
    for (const key of keys) {
      if (!key?.startsWith(PREFIX)) continue;
      const entry = parse(attempt(() => this.storage!.getItem(key)) ?? null);
      if (!entry || this.expired(entry)) this.drop(key);
    }
  }

  private expired({ savedAt }: Entry): boolean {
    return this.now() - savedAt >= DRAFT_TTL_MS;
  }

  private drop(key: string): void {
    attempt(() => this.storage?.removeItem(key));
  }
}

export const drafts = new Drafts(attempt(() => globalThis.localStorage));
