import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { attachedOf, type Attached, type SentFile } from "../shared/protocol.ts";
import { imageBlock } from "./images.ts";
import { fileNote } from "./uploads.ts";

// 受信箱の1件。持ち主の文、bot への依頼、bot が終わった知らせのどれか。
// owner は、持ち主が送った文。
export type Letter = { id: string; text: string; owner?: true } & Attached;
export const letter = (text: string, images?: string[], files?: SentFile[]): Letter => ({ id: crypto.randomUUID(), text, ...attachedOf({ images, files }) });

// 画像と添えたファイルの案内は文の前に置く。画像だけの1通には、文の block を足さない（空の文は API が断る）。
export function contentOf(home: string, letters: Letter[]) {
  return letters.flatMap(({ text, images = [], files = [] }) => [
    ...images.map((name) => imageBlock(home, name) ?? { type: "text" as const, text: `（添えた画像 ${name} が手元に無く、渡せなかった）` }),
    ...(files.length === 0 ? [] : [{ type: "text" as const, text: fileNote(home, files) }]),
    ...(text === "" ? [] : [{ type: "text" as const, text }]),
  ]);
}

type Sent = { uuid: string; letters: Letter[] };

// 返事の間、後から文を足せる入力。
export class Mail implements AsyncIterable<SDKUserMessage> {
  readonly #sent: Sent[] = [];
  readonly #noted = new Set<string>();
  #waiting: Sent[] = [];
  #closed = false;
  #wake = () => {};

  constructor(private readonly home: string) {}

  // 同時に渡す文は1つのメッセージにまとめる。分けると、1つめだけを読んで返事を始めることがある。
  add(letters: Letter[]): void {
    if (letters.length === 0) return;
    const message = { uuid: crypto.randomUUID(), letters };
    this.#sent.push(message);
    this.#waiting.push(message);
    this.#wake();
  }

  // 前に聞いたときから、新しく読まれた文。read は、Claude Code が読んだと返してきた uuid。
  newlyRead(read: ReadonlySet<string>): Letter[] {
    const found = this.#sent.filter(({ uuid }) => read.has(uuid) && !this.#noted.has(uuid));
    for (const { uuid } of found) this.#noted.add(uuid);
    return found.flatMap(({ letters }) => letters);
  }

  // 読んだ印を返さない Claude Code では、全部読まれたと見なす。
  allRead(read: ReadonlySet<string>): boolean {
    return this.#sent.every(({ uuid }) => read.size === 0 || read.has(uuid));
  }

  // 読んだ印は、読んだ直後の出来事と結果に付いて届く。途中で止まって印が無いときは、途中で足した文を読まれていないと見なす。消えるより、2回届くほうがよい。
  unread(read: ReadonlySet<string>, replied: boolean, done: boolean): Letter[] {
    const wasRead = (uuid: string, index: number) => (read.size > 0 ? read.has(uuid) : replied && (index === 0 || done));
    return this.#sent.filter(({ uuid }, index) => !wasRead(uuid, index)).flatMap(({ letters }) => letters);
  }

  close(): void {
    this.#closed = true;
    this.#wake();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      const next = this.#waiting.shift();
      if (next) yield { type: "user", uuid: next.uuid, message: { role: "user", content: contentOf(this.home, next.letters) }, parent_tool_use_id: null } as SDKUserMessage;
      else if (this.#closed) return;
      else await new Promise<void>((resolve) => { this.#wake = resolve; });
    }
  }
}
