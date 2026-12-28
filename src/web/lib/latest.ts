type Load<T> = (signal: AbortSignal) => Promise<T>;

const MAX_PENDING = 2;
const STUCK_MS = 20_000;

// 何度も読み直す値の、いちばん新しい返事だけを渡す。返事が更新の間隔より遅い経路でも値が届くよう、前の要求は新しい返事が来るまで捨てない。
export class Latest<T> {
  private turn = 0;
  private applied = 0;
  private readonly pending = new Map<number, { abort: AbortController; startedAt: number }>();

  constructor(
    private readonly onValue: (value: T) => void,
    private readonly onFailure: (reason: unknown) => void,
    private readonly now: () => number = Date.now,
  ) {}

  start(load: Load<T>): void {
    const turn = ++this.turn;
    const abort = new AbortController();
    this.pending.set(turn, { abort, startedAt: this.now() });
    load(abort.signal)
      .then(
        (value) => {
          if (abort.signal.aborted) return;
          this.applied = turn;
          this.drop((other) => other < turn);
          this.onValue(value);
        },
        (reason: unknown) => {
          if (!abort.signal.aborted && turn > this.applied) this.onFailure(reason);
        },
      )
      .finally(() => this.pending.delete(turn));
  }

  // 返事の来ない要求が溜まっている間は、時間の経った物を捨てるまで増やさない。
  poll(load: Load<T>): void {
    this.drop((_, startedAt) => this.now() - startedAt >= STUCK_MS);
    if (this.pending.size < MAX_PENDING) this.start(load);
  }

  stop(): void {
    this.drop(() => true);
  }

  private drop(when: (turn: number, startedAt: number) => boolean): void {
    for (const [turn, { abort, startedAt }] of this.pending) {
      if (!when(turn, startedAt)) continue;
      abort.abort();
      this.pending.delete(turn);
    }
  }
}
