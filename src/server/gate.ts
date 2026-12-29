import { controlFile, readJson, serverFile, writeJson, type Control, type ServerStatus } from "./updatefiles.ts";

// 更新のために止めたことを、持ち主の停止や時間切れと見分ける印。
export const PAUSED = new Error("サーバーの更新のために止めた");
// 道具の区切りを待つ長さ。過ぎたら、動いている道具ごと止める。持ち主の文を待たせる長さの大半になる。
const GRACE_MS = 30_000;

// asked は、次の道具の区切りで止まる合図。cut は、区切りを待たずに止める合図。
export type Pause = { asked: AbortSignal; cut: AbortSignal };

// 更新のための後回し。holding の間は、CoS の新しい返事と、待っていた bot を始めない。
// pause の指示では、動いている返事と bot も続きから動かせる形で止める。後回しが解けると、どれも続きから動く。
export class Gate {
  holding = false;
  graceMs = GRACE_MS;
  readonly #released = new Set<() => void>();
  #asked = new AbortController();
  #cut = new AbortController();
  #timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly home: string) {}

  // 始めるときに受け取った合図は、次の更新には使い回さない。
  get pause(): Pause {
    return { asked: this.#asked.signal, cut: this.#cut.signal };
  }

  onRelease(listener: () => void): void {
    this.#released.add(listener);
  }

  // busy を見てから holding を立てるまで、間に何も挟まない。空いたと見た後に新しい仕事が始まらない。
  sync(busy: () => boolean, now = Date.now()): { closed: boolean; controlId?: string } {
    const control = readJson<Control>(controlFile(this.home));
    if (!control || !(control.until > now)) {
      if (this.holding) this.#release();
      return { closed: false };
    }
    if (control.mode !== "when_idle" || !busy()) this.holding = true;
    if (control.mode === "pause") this.#pauseRunning();
    return { closed: this.holding && !busy(), controlId: control.id };
  }

  report(port: number, version: string | undefined, busy: () => boolean): void {
    const now = Date.now();
    const status: ServerStatus = { pid: process.pid, version, ...this.sync(busy, now), updatedAt: now };
    writeJson(serverFile(this.home, port), status);
  }

  #pauseRunning(): void {
    if (this.#asked.signal.aborted) return;
    const cut = this.#cut;
    this.#timer = setTimeout(() => cut.abort(PAUSED), this.graceMs);
    this.#asked.abort(PAUSED);
  }

  #release(): void {
    this.holding = false;
    clearTimeout(this.#timer);
    if (this.#asked.signal.aborted) {
      this.#asked = new AbortController();
      this.#cut = new AbortController();
    }
    for (const listener of this.#released) listener();
  }
}
