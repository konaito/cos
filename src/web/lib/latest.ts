type Load<T> = (signal: AbortSignal) => Promise<T>;

const MAX_PENDING = 2;
const STUCK_MS = 20_000;

// 時間切れで返事を受け取れなかった。失敗として知らせず、前の値を残して次の回に読み直す。
export class Unanswered extends Error {}

// 何度も読み直す値の、いちばん新しい返事だけを渡す。返事が更新の間隔より遅い経路でも値が届くよう、前の要求は新しい返事が来るまで捨てない。
export class Latest<T> {
  private turn = 0;
  private applied = 0;
  private again?: Load<T>;
  private readonly pending = new Map<number, { abort: AbortController; startedAt: number }>();

  constructor(
    private readonly onValue: (value: T) => void,
    private readonly onFailure: (reason: unknown) => void,
    private readonly now: () => number = Date.now,
    private readonly oneAtATime = false,
  ) {}

  // oneAtATime の間に頼まれた読み直しは、いまの返事の後に1回だけ流す。取得の後の変更を読み落とさないため。
  start(load: Load<T>): void {
    if (this.oneAtATime && this.pending.size > 0) {
      this.again = load;
      return;
    }
    const turn = ++this.turn;
    const abort = new AbortController();
    this.pending.set(turn, { abort, startedAt: this.now() });
    let unanswered = false;
    load(abort.signal)
      .then(
        (value) => {
          if (abort.signal.aborted) return;
          this.applied = turn;
          this.drop((other) => other < turn);
          this.onValue(value);
        },
        (reason: unknown) => {
          unanswered = reason instanceof Unanswered;
          if (!unanswered && !abort.signal.aborted && turn > this.applied) this.onFailure(reason);
        },
      )
      .finally(() => {
        this.pending.delete(turn);
        if (abort.signal.aborted) return;
        const again = this.again;
        this.again = undefined;
        // 打ち切った直後に取り直すと、返らない間は休みなく接続を張り直す。
        if (again && !unanswered) this.start(again);
      });
  }

  // 返事の来ない要求が溜まっている間は、時間の経った物を捨てるまで増やさない。
  poll(load: Load<T>): void {
    this.drop((_, startedAt) => this.now() - startedAt >= STUCK_MS);
    if (this.pending.size < (this.oneAtATime ? 1 : MAX_PENDING)) this.start(load);
  }

  stop(): void {
    this.again = undefined;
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
