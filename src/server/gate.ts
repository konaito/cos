import { controlFile, readJson, serverFile, writeJson, type Control, type ServerStatus } from "./updatefiles.ts";

// 更新のための後回し。holding の間は、CoS の新しい返事と、待っていた bot を始めない。動いている仕事と、その下の bot は止めない。
export class Gate {
  holding = false;
  readonly #released = new Set<() => void>();

  constructor(private readonly home: string) {}

  onRelease(listener: () => void): void {
    this.#released.add(listener);
  }

  // busy を見てから holding を立てるまで、間に何も挟まない。空いたと見た後に新しい仕事が始まらない。
  sync(busy: () => boolean, now = Date.now()): { closed: boolean; controlId?: string } {
    const control = readJson<Control>(controlFile(this.home));
    if (!control || !(control.until > now)) {
      if (this.holding) {
        this.holding = false;
        for (const listener of this.#released) listener();
      }
      return { closed: false };
    }
    if (control.mode === "drain" || !busy()) this.holding = true;
    return { closed: this.holding && !busy(), controlId: control.id };
  }

  report(port: number, version: string | undefined, busy: () => boolean): void {
    const now = Date.now();
    const status: ServerStatus = { pid: process.pid, version, ...this.sync(busy, now), updatedAt: now };
    writeJson(serverFile(this.home, port), status);
  }
}
