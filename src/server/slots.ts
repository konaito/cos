type SlotState = { limit?: number; running: number; waiting: number };
type SlotOptions = { signal?: AbortSignal };

type Waiting = { id: string; start: () => void; cancel: (reason: unknown) => void };

// サーバー全体で同時に動く bot を数える。上限を渡したときだけ、空くまで頼まれた順に待たせる。
export class Slots {
  readonly #running = new Set<string>();
  #queue: Waiting[] = [];

  constructor(readonly limit?: number) {
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 2)) throw new Error(`同時に動く bot の数は2以上の整数にする（いまの値: ${limit}）`);
  }

  get state(): SlotState {
    return { limit: this.limit, running: this.#running.size, waiting: this.#queue.length };
  }

  async take(id: string, { signal }: SlotOptions = {}): Promise<void> {
    signal?.throwIfAborted();
    if (this.#running.has(id) || this.#queue.some((waiting) => waiting.id === id)) throw new Error(`${id} はもう空きを取っているか、待っている`);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const onAbort = () => this.#cancel(id, signal!.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    this.#queue.push({ id, start: resolve, cancel: reject });
    this.#fill();
    try {
      await promise;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  free(id: string): void {
    this.#cancel(id, new Error(`${id} は始まる前に取りやめた`));
    if (this.#running.delete(id)) this.#fill();
  }

  async use<T>(id: string, options: SlotOptions, run: () => Promise<T>): Promise<T> {
    await this.take(id, options);
    try {
      return await run();
    } finally {
      this.free(id);
    }
  }

  #cancel(id: string, reason: unknown): void {
    const waiting = this.#queue.find((candidate) => candidate.id === id);
    if (!waiting) return;
    this.#queue = this.#queue.filter((candidate) => candidate !== waiting);
    waiting.cancel(reason);
  }

  #fill(): void {
    this.#queue = this.#queue.filter(({ id, start }) => {
      if (this.limit !== undefined && this.#running.size >= this.limit) return true;
      this.#running.add(id);
      start();
      return false;
    });
  }
}
