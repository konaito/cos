export type SlotState = { limit: number; running: number; waiting: number };
export type SlotOptions = {
  // ほかの bot の終わりを待つ bot。上限の半分までにして、待つ側だけで埋まって止まるのを防ぐ。
  leads?: boolean;
  signal?: AbortSignal;
};

type Waiting = { id: string; leads: boolean; start: () => void; cancel: (reason: unknown) => void };

// サーバー全体で同時に動く bot の数。空くまで、頼まれた順に待たせる。
export class Slots {
  readonly #running = new Map<string, boolean>();
  #queue: Waiting[] = [];

  constructor(readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 2) throw new Error(`同時に動く bot の数は2以上の整数にする（いまの値: ${limit}）`);
  }

  get state(): SlotState {
    return { limit: this.limit, running: this.#running.size, waiting: this.#queue.length };
  }

  async take(id: string, { leads = false, signal }: SlotOptions = {}): Promise<void> {
    signal?.throwIfAborted();
    if (this.#running.has(id) || this.#queue.some((waiting) => waiting.id === id)) throw new Error(`${id} はもう空きを取っているか、待っている`);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const onAbort = () => this.#cancel(id, signal!.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    this.#queue.push({ id, leads, start: resolve, cancel: reject });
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
    this.#queue = this.#queue.filter(({ id, leads, start }) => {
      if (this.#running.size >= this.limit) return true;
      const leading = [...this.#running.values()].filter(Boolean).length;
      if (leads && leading >= Math.floor(this.limit / 2)) return true;
      this.#running.set(id, leads);
      start();
      return false;
    });
  }
}
