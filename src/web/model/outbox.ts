import type { FileRef, QueuedMessage } from "./timeline.ts";

const RETRY_MS = [1000, 2000, 4000];

// 送り終わった（サーバーが受けた）文には delivered が付く。記録が画面に届くのは、その後になることがある。
export type OutboxMessage = QueuedMessage & { delivered?: true };

type OutboxDeps = {
  createId: () => string;
  send: (message: QueuedMessage) => Promise<void>;
  // 通信が切れて、届いたか分からない失敗。同じ ID で送り直せば1通になる。
  isRetryable: (reason: unknown) => boolean;
  isRecorded: (messageId: string) => boolean;
  wait: (ms: number) => Promise<void>;
  onChange: (messages: readonly OutboxMessage[]) => void;
  onDrained: () => void;
  onFailed: (text: string, reason: unknown, images: string[], files: FileRef[]) => void;
  // 送り終わっていない文がある間は true。
  hold?: (holding: boolean) => void;
};

// 送っていない文はこのページの中にしか無いので、閉じたり読み込み直したりする前に、ブラウザに確かめさせる。
const confirmLeave = (event: Event) => event.preventDefault();
// Outbox は会話ごとにあるので、送り中の物が1つでも残る間は外さない。
const holders = new Set<Outbox>();
function holdPage(holder: Outbox, holding: boolean): void {
  if (holding) holders.add(holder);
  else holders.delete(holder);
  if (holders.size > 0) globalThis.addEventListener?.("beforeunload", confirmLeave);
  else globalThis.removeEventListener?.("beforeunload", confirmLeave);
}

export async function retrying<T>(attempt: () => Promise<T>, isRetryable: (reason: unknown) => boolean, wait: (ms: number) => Promise<void>): Promise<T> {
  for (const ms of RETRY_MS) {
    try {
      return await attempt();
    } catch (reason) {
      if (!isRetryable(reason)) throw reason;
      await wait(ms);
    }
  }
  return attempt();
}

export class Outbox {
  private messages: readonly OutboxMessage[] = [];
  private waiting: QueuedMessage[] = [];
  private sending?: { messageId: string; settled: Promise<void> };
  private unsure?: QueuedMessage;

  constructor(private readonly deps: OutboxDeps) {}

  enqueue(text: string, images: string[] = [], files: FileRef[] = []): void {
    const same = this.unsure?.text === text && (this.unsure.images ?? []).join() === images.join() && JSON.stringify(this.unsure.files ?? []) === JSON.stringify(files);
    const messageId = same ? this.unsure!.messageId : this.deps.createId();
    this.unsure = undefined;
    const message = { messageId, text, ...(images.length > 0 ? { images } : {}), ...(files.length > 0 ? { files } : {}) };
    this.waiting.push(message);
    this.change([...this.messages.filter((other) => !this.deps.isRecorded(other.messageId)), message]);
    if (!this.sending) void this.drain();
  }

  // まだ送っていない文なら取り下げる。送っている途中なら、届くか失敗するまで待つ。
  async withdraw(messageId: string): Promise<boolean> {
    if (this.waiting.some((message) => message.messageId === messageId)) {
      this.waiting = this.waiting.filter((message) => message.messageId !== messageId);
      this.change(this.messages.filter((message) => message.messageId !== messageId));
      return true;
    }
    if (this.sending?.messageId === messageId) await this.sending.settled;
    return false;
  }

  private change(messages: readonly OutboxMessage[]): void {
    this.messages = messages;
    this.deps.onChange(messages);
  }

  private async drain(): Promise<void> {
    const hold = this.deps.hold ?? ((holding: boolean) => holdPage(this, holding));
    hold(true);
    for (let message = this.waiting.shift(); message; message = this.waiting.shift()) {
      const sent = this.deliver(message);
      this.sending = { messageId: message.messageId, settled: sent.then(() => undefined) };
      const failure = await sent;
      if (failure) this.giveBack(message, failure.reason);
      else this.change(this.messages.map((other) => (other.messageId === message.messageId ? { ...other, delivered: true as const } : other)));
    }
    this.sending = undefined;
    hold(false);
    this.deps.onDrained();
  }

  private async deliver(message: QueuedMessage): Promise<{ reason: unknown } | undefined> {
    try {
      await retrying(() => this.deps.send(message), this.deps.isRetryable, this.deps.wait);
      return undefined;
    } catch (reason) {
      return this.deps.isRecorded(message.messageId) ? undefined : { reason };
    }
  }

  // 後の文だけが先に届かないよう、まだ送っていない文も一緒に戻す。
  private giveBack(message: QueuedMessage, reason: unknown): void {
    const returned = [message, ...this.waiting];
    this.waiting = [];
    if (this.deps.isRetryable(reason)) this.unsure = message;
    this.change(this.messages.filter((other) => !returned.includes(other)));
    this.deps.onFailed(returned.map((other) => other.text).filter((text) => text !== "").join("\n"), reason, returned.flatMap((other) => other.images ?? []), returned.flatMap((other) => other.files ?? []));
  }
}

export function joinDraft(restored: string, draft: string): string {
  if (restored === "") return draft;
  return draft.trim() === "" ? restored : `${restored}\n${draft}`;
}
