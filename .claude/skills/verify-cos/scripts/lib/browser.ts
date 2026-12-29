import { join } from "node:path";
import type { State } from "./place.ts";
import { sh, sleep } from "./process.ts";

// Mac のネットワークのインターフェースが増減すると、Chrome は 127.0.0.1 への通信も落とす。
// 仮想マシンが vmenet と bridge を作り直す数秒のあいだ続く（2026-12-27、ほかのセッションの
// 仮想マシンが bridge103 を消した時刻に、台本の読み込みが net::ERR_NETWORK_CHANGED で3回続けて落ちた）。
const TRANSIENT_BROWSER_FAILURE = /no response came back|ERR_NETWORK_CHANGED|page_wedged|stopped responding/;
const BROWSER_ATTEMPTS = 6;

declare const answer: unique symbol;
// ページの中で動かす式。T は返ってくる値の形。
export type Probe<T> = string & { readonly [answer]: T };
export const probe = <T>(expression: string) => expression as Probe<T>;

const SIZE = probe<[number, number]>("[innerWidth, innerHeight]");

// 1つの機能が Browser を何個か作ることがあるので、合わせて数える。
export const browserUse = { calls: 0, ms: 0 };

export class Browser {
  networkErrors = 0;

  constructor(
    private readonly state: State,
    private readonly feature: string,
  ) {}

  private ab(args: string[], repeatable = false): string {
    for (let attempt = 1; ; attempt++) {
      const began = performance.now();
      const result = sh(["agent-browser", "--session", this.state.session, ...args], { timeoutMs: 60_000 });
      browserUse.calls++;
      browserUse.ms += performance.now() - began;
      if (result.code === 0) return result.stdout;
      const message = result.stderr || result.stdout;
      if (message.includes("ERR_NETWORK_CHANGED")) this.networkErrors++;
      if (!repeatable || attempt >= BROWSER_ATTEMPTS || !TRANSIENT_BROWSER_FAILURE.test(message)) {
        throw new Error(`agent-browser ${args.join(" ")} が失敗した（${attempt}回目）: ${message}`);
      }
      console.log(`RETRY ${this.feature} / agent-browser ${args[0]}（${attempt}回目）— ${message.split("\n")[0]}`);
      Bun.sleepSync(1000 * attempt);
    }
  }

  open(path: string): void {
    this.ab(["open", `${this.state.url}${path}`], true);
  }

  // 読み込み直さずに、戻る・進むと同じ popstate で画面の中のまま移る。
  navigate(path: string): void {
    this.eval(`(history.pushState(null, "", ${JSON.stringify(path)}), dispatchEvent(new PopStateEvent("popstate")), true)`);
  }

  click(selector: string): void {
    this.ab(["click", selector]);
  }

  hover(selector: string): void {
    this.ab(["hover", selector]);
  }

  focus(selector: string): void {
    this.ab(["focus", selector]);
  }

  fill(selector: string, text: string): void {
    this.ab(["fill", selector, text]);
  }

  abortRequests(path: string): void {
    this.ab(["network", "route", `${this.state.url}${path}`, "--abort"]);
  }

  answerRequests(path: string, body: unknown): void {
    this.ab(["network", "route", `${this.state.url}${path}`, "--body", JSON.stringify(body)]);
  }

  restoreRequests(): void {
    this.ab(["network", "unroute"], true);
  }

  size(): [number, number] {
    return this.eval(SIZE);
  }

  viewport(width: number, height: number, scale = 1): void {
    this.ab(["set", "viewport", String(width), String(height), String(scale)]);
  }

  dark(on: boolean): void {
    this.eval(`document.documentElement.classList.toggle("dark", ${on})`);
  }

  reducedMotion(on: boolean): void {
    this.ab(["set", "media", "light", ...(on ? ["reduced-motion"] : [])]);
  }

  select(selector: string, value: string): void {
    this.ab(["select", selector, value]);
  }

  mouse(x: number, y: number, wheel: number): void {
    this.ab(["mouse", "move", String(x), String(y)]);
    this.ab(["mouse", "wheel", String(wheel)]);
  }

  press(key: string): void {
    this.ab(["press", key]);
  }

  keydown(key: string): void {
    this.ab(["keydown", key]);
  }

  keyup(key: string): void {
    this.ab(["keyup", key]);
  }

  errors(): string[] {
    const lines = [this.ab(["errors"], true), ...this.ab(["console"], true).split("\n").filter((line) => /^\s*\[(error|warning)\]/i.test(line))];
    return lines.filter((line) => line.trim() !== "" && !/ERR_NETWORK_CHANGED|ERR_FAILED|no (page )?errors/i.test(line));
  }

  eval<T>(expression: Probe<T> | string): T {
    const output = this.ab(["eval", `JSON.stringify(${expression})`], true);
    return JSON.parse(JSON.parse(output) as string) as T;
  }

  async until<T>(what: string, expression: Probe<T> | string, accept: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    let last: T | undefined;
    for (;;) {
      last = this.eval<T>(expression);
      if (accept(last)) return last;
      if (Date.now() > deadline) throw new Error(`${what} を待ったが、${timeoutMs}ms で成り立たなかった。最後の値: ${JSON.stringify(last)}`);
      await sleep(250);
    }
  }

  async untilTrue(what: string, expression: string, timeoutMs?: number): Promise<boolean> {
    return this.until<boolean>(what, expression, (value) => value, timeoutMs);
  }

  // 要素だけの撮影は、撮る間にページの幅を1pxにすることがあり、サイドバーが作り直される。
  screenshot(name: string): string {
    const path = join(this.state.evidenceDir, `${this.feature}-${name}.png`);
    this.ab(["screenshot", path], true);
    return path;
  }
}
