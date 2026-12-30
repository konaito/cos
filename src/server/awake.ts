const TICK_MS = 5_000;
// 刻みの間隔がこれ以上空いたら、寝ていたと数える。25秒ほどの詰まりは、動いていた時間に残す。
export const SLEEP_GAP_MS = 60_000;

// パソコンがスリープしていた時間を進めない時計。
// スリープ中に performance.now() が止まるとは確かめられないので、定期の刻みの間に壁時計が飛んだ分を引く。
export class AwakeClock {
  #seen = Date.now();
  #slept = 0;
  readonly #listeners = new Set<(ms: number) => void>();

  constructor() {
    setInterval(() => this.tick(), TICK_MS).unref();
  }

  now(): number {
    this.tick();
    return Date.now() - this.#slept;
  }

  tick(): void {
    const now = Date.now();
    const gap = now - this.#seen;
    this.#seen = now;
    if (gap < SLEEP_GAP_MS) return;
    const ms = gap - TICK_MS;
    this.#slept += ms;
    for (const listener of this.#listeners) listener(ms);
  }

  onSleep(listener: (ms: number) => void): void {
    this.#listeners.add(listener);
  }
}
