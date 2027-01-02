// サーバーが止まった長さと、そのときの負荷を残す。会話の中身、ID、パスは入れない。
// 外のコマンドは呼ばず、毎秒の分はカーネルへの問い合わせだけにする。
import { dlopen, ptr } from "bun:ffi";
import { appendFileSync, mkdirSync } from "node:fs";
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { freemem, loadavg } from "node:os";
import { dirname, join } from "node:path";
import { MIN_SLEEP_MS, systemClock, timesOf, type Times } from "./awake.ts";

export const STALL_MS = 7_000;
export const MAX_BYTES = 256 * 1024;
const TICK_MS = 1_000;
const UP_EVERY_MS = 10 * 60_000;
const KINDS = 5;
const MB = 1024 * 1024;

export type Work = { kind: string; count: number; totalMs: number; maxMs: number };

export type Stall = {
  type: "stall";
  at: string;
  pid: number;
  version?: string;
  // 起きていた間に、毎秒の刻みが空いた長さ。
  ms: number;
  // 空いている間に寝た長さ。ms には入らない。null は分からない。
  sleptMs: number | null;
  cpuMs: number;
  majorFaults: number;
  involuntarySwitches: number;
  // 1分の負荷の前と後、5分の負荷。
  load: [number, number, number];
  swapUsedMB?: number;
  freeMB: number;
  rssMB: number;
  work: Work[];
};
// 頻度の分母。前の行からの、起きて動いていた長さ。
export type Up = { type: "up"; at: string; pid: number; upMs: number };

const spent = new Map<string, Omit<Work, "kind">>();

// 主スレッドで同期に進む区間を、種類の名前で数える。Promise を返す処理は、最初の await までが入る。
export function work<T>(kind: string, run: () => T): T {
  const started = performance.now();
  try {
    return run();
  } finally {
    const ms = performance.now() - started;
    const known = spent.get(kind);
    if (known) {
      known.count++;
      known.totalMs += ms;
      known.maxMs = Math.max(known.maxMs, ms);
    } else spent.set(kind, { count: 1, totalMs: ms, maxMs: ms });
  }
}

function takeWork(): Work[] {
  const all = [...spent].map(([kind, each]) => ({ kind, count: each.count, totalMs: Math.round(each.totalMs), maxMs: Math.round(each.maxMs) }));
  spent.clear();
  return all.sort((a, b) => b.totalMs - a.totalMs).slice(0, KINDS);
}

// 宛先の文字列は残さず、決まった語だけにする。
const RESOURCES = new Set(["attention", "bots", "conversations", "files", "images", "launcher", "models", "permits", "search", "settings", "state", "uploads"]);
const ACTIONS = new Set(["commands", "events", "jobs", "log", "messages", "sessions", "stop", "tools"]);

export function httpKind(method: string, url: string): string {
  const [, api, resource = "", , action = ""] = new URL(url).pathname.split("/");
  const verb = method === "GET" || method === "POST" ? method : "OTHER";
  if (api !== "api") return `http ${verb} page`;
  const name = RESOURCES.has(resource) ? resource : "other";
  return `http ${verb} ${name}${name === "conversations" && ACTIONS.has(action) ? `/${action}` : ""}`;
}

function swapReader(): () => number | undefined {
  if (process.platform !== "darwin") return () => undefined;
  try {
    const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", { sysctlbyname: { args: ["ptr", "ptr", "ptr", "ptr", "usize"], returns: "i32" } });
    const name = Buffer.from("vm.swapusage\0");
    return () => {
      // struct xsw_usage は total、avail、used の順の u64 で始まる（<sys/sysctl.h>）。
      const usage = new BigUint64Array(4);
      const size = new BigUint64Array([BigInt(usage.byteLength)]);
      return symbols.sysctlbyname(ptr(name), ptr(usage), ptr(size), null, 0) === 0 ? Math.round(Number(usage[2]) / MB) : undefined;
    };
  } catch {
    return () => undefined;
  }
}

// 時計を読めない環境では、寝た時間を分けられないので、sleptMs を残さない。
function processTimes(): Times {
  const clock = systemClock();
  return clock ? timesOf(clock) : () => ({ upMs: performance.now(), sleptMs: undefined });
}

export const stallsFile = (home: string, port: number) => join(home, "stalls", `${port}.jsonl`);

type Options = { file: string; version?: string; times?: Times; maxBytes?: number };

export class StallWatch {
  readonly #file: string;
  readonly #version?: string;
  readonly #times: Times;
  readonly #maxBytes: number;
  readonly #swap = swapReader();
  #last: ReturnType<StallWatch["sample"]>;
  #upMs = 0;
  #written: Promise<void> = Promise.resolve();
  #timer?: ReturnType<typeof setInterval>;
  #failed = false;

  constructor({ file, version, times = processTimes(), maxBytes = MAX_BYTES }: Options) {
    this.#file = file;
    this.#version = version?.slice(0, 12);
    this.#times = times;
    this.#maxBytes = maxBytes;
    this.#last = this.sample();
  }

  start(): void {
    this.#timer = setInterval(() => this.tick(), TICK_MS);
    this.#timer.unref();
    // 立て直しのたびに、最後の分が分母から抜けないようにする。終了の途中は非同期で書けない。
    process.once("exit", () => {
      if (this.#timer && this.#upMs > 0) this.#writeNow(this.#takeUp());
    });
  }

  #writeNow(record: Up): void {
    try {
      mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
      appendFileSync(this.#file, this.#line(record), { mode: 0o600 });
    } catch (error) {
      console.error(`停止の記録を書けなかった: ${String(error)}`);
    }
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  // 書き終わるまで待つ。
  flush(): Promise<void> {
    return this.#written;
  }

  private sample() {
    const times = this.#times();
    const usage = process.resourceUsage();
    const cpu = process.cpuUsage();
    return times && { ...times, cpuMs: (cpu.user + cpu.system) / 1000, majorFaults: usage.majorPageFault, involuntarySwitches: usage.involuntaryContextSwitches, load: loadavg() };
  }

  tick(): void {
    const now = this.sample();
    const done = takeWork();
    const last = this.#last;
    if (!now) return;
    this.#last = now;
    if (!last) return;
    const ms = Math.round(now.upMs - last.upMs);
    this.#upMs += ms;
    if (ms >= STALL_MS) {
      const round = (value: number) => Math.round(value * 100) / 100;
      this.#write({
        type: "stall",
        at: new Date().toISOString(),
        pid: process.pid,
        version: this.#version,
        ms,
        sleptMs: now.sleptMs === undefined || last.sleptMs === undefined ? null : Math.max(0, Math.round(now.sleptMs - last.sleptMs)),
        cpuMs: Math.round(now.cpuMs - last.cpuMs),
        majorFaults: now.majorFaults - last.majorFaults,
        involuntarySwitches: now.involuntarySwitches - last.involuntarySwitches,
        load: [round(last.load[0]!), round(now.load[0]!), round(now.load[1]!)],
        swapUsedMB: this.#swap(),
        freeMB: Math.round(freemem() / MB),
        rssMB: Math.round(process.memoryUsage.rss() / MB),
        work: done,
      });
      this.#write(this.#takeUp());
    } else if (this.#upMs >= UP_EVERY_MS) this.#write(this.#takeUp());
  }

  #takeUp(): Up {
    const upMs = this.#upMs;
    this.#upMs = 0;
    return { type: "up", at: new Date().toISOString(), pid: process.pid, upMs };
  }

  #line(record: Stall | Up): string {
    return `${JSON.stringify(record)}\n`;
  }

  #write(record: Stall | Up): void {
    const line = this.#line(record);
    this.#written = this.#written
      .then(async () => {
        await mkdir(dirname(this.#file), { recursive: true, mode: 0o700 });
        const size = (await stat(this.#file).catch(() => undefined))?.size ?? 0;
        // 残すのは、いまの1つと前の1つ。
        if (size > 0 && size + Buffer.byteLength(line) > this.#maxBytes) await rename(this.#file, `${this.#file}.1`);
        await appendFile(this.#file, line, { mode: 0o600 });
      })
      .catch((error) => {
        if (!this.#failed) console.error(`停止の記録を書けなかった: ${String(error)}`);
        this.#failed = true;
      });
  }
}

export type Summary = {
  upHours: number;
  stalls: number;
  perHour?: number;
  over15s: number;
  // 空きの中で寝ていた分。寝入りと起き抜けの遅れが混ざるので、ほかの数に入れない。
  acrossSleep: number;
  // computing は CPU を使っていた、waiting は数えた処理の中で待った、notRunning はどちらでもない。
  by: { computing: number; waiting: number; notRunning: number };
  medianMs?: number;
  maxMs?: number;
  medianSwapUsedMB?: number;
  medianLoad1?: number;
  medianMajorFaults?: number;
  kinds: { kind: string; stalls: number }[];
};

const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];

export function summarize(records: (Stall | Up)[]): Summary {
  const all = records.filter((record) => record.type === "stall");
  // awake.ts と同じく、これより短い差は時計の読みのずれで、寝たと扱わない。
  const stalls = all.filter((stall) => (stall.sleptMs ?? 0) < MIN_SLEEP_MS);
  const upHours = records.reduce((total, record) => total + (record.type === "up" ? record.upMs : 0), 0) / 3_600_000;
  const by = { computing: 0, waiting: 0, notRunning: 0 };
  const kinds = new Map<string, number>();
  for (const stall of stalls) {
    const computing = stall.cpuMs >= stall.ms / 2;
    const waiting = !computing && stall.work.reduce((total, each) => total + each.totalMs, 0) >= stall.ms / 2;
    by[computing ? "computing" : waiting ? "waiting" : "notRunning"]++;
    // 停止の半分以上を占めた処理だけを、原因の候補に数える。
    for (const { kind, totalMs } of stall.work) if (totalMs >= stall.ms / 2) kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
  }
  return {
    upHours,
    stalls: stalls.length,
    perHour: upHours > 0 ? stalls.length / upHours : undefined,
    over15s: stalls.filter((stall) => stall.ms >= 15_000).length,
    acrossSleep: all.length - stalls.length,
    by,
    medianMs: median(stalls.map((stall) => stall.ms)),
    maxMs: stalls.length ? Math.max(...stalls.map((stall) => stall.ms)) : undefined,
    medianSwapUsedMB: median(stalls.flatMap((stall) => stall.swapUsedMB ?? [])),
    medianLoad1: median(stalls.map((stall) => stall.load[1])),
    medianMajorFaults: median(stalls.map((stall) => stall.majorFaults)),
    kinds: [...kinds].map(([kind, count]) => ({ kind, stalls: count })).sort((a, b) => b.stalls - a.stalls),
  };
}
