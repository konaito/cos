import type { ConversationSummary } from "../../../../../src/shared/protocol.ts";
import { Browser } from "./browser.ts";
import type { Feature } from "./drive.ts";
import { type Bar, BAR, CLOSED_CARD, COMPOSER_READY, ROOT, type Root, TOGGLE_BAR } from "./page.ts";
import type { State } from "./place.ts";
import { sleep } from "./process.ts";
import { api } from "./server.ts";

const NEW_CONVERSATION_READY_MS = 3000;

export type Check = { feature: string; step: string; ok: boolean; detail: string };

export class Run {
  readonly browser: Browser;

  constructor(
    readonly state: State,
    readonly feature: Feature,
    readonly checks: Check[] = [],
  ) {
    this.browser = new Browser(state, feature);
  }

  check(step: string, ok: boolean, detail = ""): void {
    this.checks.push({ feature: this.feature, step, ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"} ${this.feature} / ${step}${detail ? ` — ${detail}` : ""}`);
  }

  same(step: string, actual: unknown, expected: unknown): void {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    this.check(step, a === e, a === e ? "" : `画面 ${a.slice(0, 300)} / 期待 ${e.slice(0, 300)}`);
  }

  async openConversation(id: string): Promise<void> {
    this.browser.open(`/c/${id}`);
    await this.browser.until<Root>(`会話 ${id} の読み込み`, ROOT, (root) => root?.id === id && root.loaded === "true");
    await sleep(400);
  }

  async newConversation(): Promise<void> {
    this.browser.click('[data-testid="new-conversation"]');
    await this.browser.until<Root>(
      "新しい会話がすぐ使える",
      ROOT,
      (value) => value !== null && value.id === "" && value.status === "idle" && value.loaded === "true",
      NEW_CONVERSATION_READY_MS,
    );
    await this.browser.until<boolean>("新しい会話の入力欄にカーソルがある", COMPOSER_READY, (ready) => ready, NEW_CONVERSATION_READY_MS);
  }

  async createdId(): Promise<string> {
    const root = await this.browser.until<Root>("送信で会話が作られる", ROOT, (value) => value !== null && value.id !== "" && value.loaded === "true");
    return root!.id;
  }

  openActivity(): void {
    if (this.browser.eval<Bar>(BAR).expanded === "false") this.browser.click(TOGGLE_BAR);
  }

  openCards(): void {
    this.openActivity();
    for (let count = this.browser.eval<number>(`document.querySelectorAll('${CLOSED_CARD}').length`); count > 0; count--) {
      this.browser.click(CLOSED_CARD);
    }
  }

  async send(text: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      this.browser.fill('[data-testid="composer-input"]', text);
      this.browser.click('[data-testid="composer-send"]');
      await sleep(600);
      const error = this.browser.eval<string | null>(`document.querySelector('[data-part="send-error"]')?.textContent ?? null`);
      if (error === null) return;
      if (attempt >= 3 || !error.includes("Failed to fetch")) throw new Error(`送信が断られた（${attempt}回目）: ${error}`);
      console.log(`RETRY ${this.feature} / 送信（${attempt}回目）— ${error}`);
      await sleep(2000 * attempt);
    }
  }

  async sendWithEnter(text: string): Promise<void> {
    this.browser.fill('[data-testid="composer-input"]', text);
    this.browser.press("Enter");
  }

  async status(expected: string, timeoutMs = 30_000): Promise<void> {
    await this.browser.until<Root>(`data-run-status=${expected}`, ROOT, (root) => root?.status === expected, timeoutMs);
    await sleep(300);
  }

  // bot が全部終わり、知らせを受けた CoS の返事も終わるまで待つ。
  async settled(timeoutMs = 90_000): Promise<void> {
    await this.browser.until<Root>("bot も CoS の返事も終わる", ROOT, (root) => root !== null && root.status !== "running" && root.runningJobs === 0, timeoutMs);
    const id = this.browser.eval<Root>(ROOT)!.id;
    const deadline = Date.now() + timeoutMs;
    while ((await api<ConversationSummary>(this.state, `/api/conversations/${id}`)).running) {
      if (Date.now() > deadline) throw new Error(`会話 ${id} が ${timeoutMs}ms で終わらない`);
      await sleep(250);
    }
    await this.browser.until<Root>("画面も終わった形になる", ROOT, (root) => root?.status !== "running" && root?.runningJobs === 0);
    await sleep(300);
  }

  noErrors(): void {
    const errors = this.browser.errors();
    this.check("ページのエラーが出ていない", errors.length === 0, errors.join(" / ").slice(0, 400));
  }

  offline(): void {
    const urls = this.browser.eval<string[]>(`[location.href, ...performance.getEntriesByType("resource").map((entry) => entry.name)]`);
    const outside = urls.filter((url) => !url.startsWith(this.state.url) && !url.startsWith("data:"));
    this.check("外へ通信していない", outside.length === 0, outside.length === 0 ? `${urls.length}件すべて ${this.state.url}` : outside.join(", "));
  }
}
