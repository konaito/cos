import { dlopen } from "bun:ffi";

const TICK_MS = 5_000;
// 2つの時計は別々に読むので、そのずれより十分に大きくする。届かない分は持ち越して、合計が届いたときに引く。
export const MIN_SLEEP_MS = 1_000;
const MAX_READ_MS = 1;
const READS = 5;
// macOS の <time.h> の番号。MONOTONIC_RAW は寝ている間も進み、UPTIME_RAW は止まる（man clock_gettime）。
const CLOCK_MONOTONIC_RAW = 4;
const CLOCK_UPTIME_RAW = 8;

// ミリ秒。読めないときは 0。
export type Clock = (id: number) => number;
// ある時点からの寝た時間の合計（ミリ秒）。この回は読めなければ undefined。
export type SleptReader = () => number | undefined;

export function sleptReader(clock: Clock): SleptReader {
  return () => {
    for (let read = 0; read < READS; read++) {
      const before = clock(CLOCK_UPTIME_RAW);
      const monotonic = clock(CLOCK_MONOTONIC_RAW);
      const after = clock(CLOCK_UPTIME_RAW);
      if (!before || !monotonic || !after) return undefined;
      // 読みの間でプロセスが待たされた回は、差がその分ずれる。
      if (after - before <= MAX_READ_MS) return monotonic - (before + after) / 2;
    }
    return undefined;
  };
}

// upMs は寝ている間は進まない時計。sleptMs は寝た時間の積み上げで、2回の読みの差を使う。
export type Times = () => { upMs: number; sleptMs: number | undefined } | undefined;

export function timesOf(clock: Clock): Times {
  const slept = sleptReader(clock);
  return () => {
    const upMs = clock(CLOCK_UPTIME_RAW);
    return upMs ? { upMs, sleptMs: slept() } : undefined;
  };
}

export function systemClock(): Clock | null {
  if (process.platform !== "darwin") return null;
  try {
    const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", { clock_gettime_nsec_np: { args: ["i32"], returns: "u64" } });
    const clock: Clock = (id) => Number(symbols.clock_gettime_nsec_np(id)) / 1e6;
    return clock(CLOCK_MONOTONIC_RAW) && clock(CLOCK_UPTIME_RAW) ? clock : null;
  } catch {
    return null;
  }
}

function systemReader(): SleptReader | null {
  const clock = systemClock();
  return clock ? sleptReader(clock) : null;
}

// パソコンがスリープしていた時間を進めない時計。
// 刻みの空きはサーバーが止まっていただけのときにもできるので、寝た時間は2つの時計の差で測る。
export class AwakeClock {
  readonly #read: SleptReader | null;
  #start: number | undefined;
  #slept = 0;
  readonly #listeners = new Set<(ms: number) => void>();

  constructor(read: SleptReader | null = systemReader()) {
    this.#read = read;
    this.#start = read?.();
    setInterval(() => this.tick(), TICK_MS).unref();
  }

  get measuring(): boolean {
    return this.#read !== null;
  }

  now(): number {
    this.tick();
    return Date.now() - this.#slept;
  }

  tick(): void {
    const read = this.#read?.();
    if (read === undefined) return;
    this.#start ??= read;
    const ms = Math.round(read - this.#start - this.#slept);
    if (ms < MIN_SLEEP_MS) return;
    this.#slept += ms;
    for (const listener of this.#listeners) listener(ms);
  }

  onSleep(listener: (ms: number) => void): void {
    this.#listeners.add(listener);
  }
}
