import type { Permit } from "../shared/protocol.ts";

// 持ち主が画面で1回押すと、その操作が1回だけ通る。控えはサーバーのメモリにだけ置くので、bot はファイルでは足せない。
export type PermitAsk = Pick<Permit, "bot" | "kind" | "command" | "cwd">;
export type PermitAnswer = "allowed" | "denied" | "waiting";

type Entry = Permit & { key: string; answer?: (allow: boolean) => void };

const MAX_PENDING = 50;
// 押した後、bot が打ち直さないまま残った許可の期限。
const GRANT_MS = 60 * 60_000;
// 画面の許可で通った Bash が、確認役に届くまでの期限。
const PASS_MS = 10 * 60_000;

export class Permits {
  readonly #pending = new Map<string, Entry>();
  readonly #granted = new Map<string, number[]>();

  // セッションごとの、確認役が1回ずつ使う券。
  readonly #passes = new WeakMap<object, { kind: string; until: number }[]>();

  constructor(private readonly now: () => number = Date.now) {}

  pass(session: object, kinds: string[]): void {
    const until = this.now() + PASS_MS;
    this.#passes.set(session, [...(this.#passes.get(session) ?? []), ...kinds.map((kind) => ({ kind, until }))]);
  }

  usePass(session: object, kind: string): boolean {
    const passes = (this.#passes.get(session) ?? []).filter((pass) => pass.until > this.now());
    const at = passes.findIndex((pass) => pass.kind === kind);
    if (at >= 0) passes.splice(at, 1);
    this.#passes.set(session, passes);
    return at >= 0;
  }

  list(): Permit[] {
    return [...this.#pending.values()].map(({ key: _key, answer: _answer, ...permit }) => ({ ...permit }));
  }

  ask(ask: PermitAsk, signal: AbortSignal, waitMs: number): Promise<PermitAnswer> {
    const key = JSON.stringify([ask.bot, ask.cwd, ask.command]);
    const grants = (this.#granted.get(key) ?? []).filter((until) => until > this.now());
    if (grants.length > 0) {
      grants.shift();
      this.#granted.set(key, grants);
      return Promise.resolve("allowed");
    }
    if (signal.aborted) return Promise.resolve("waiting");
    // 待ち終わって残っている依頼が同じなら、使い回す。
    let entry = [...this.#pending.values()].find((candidate) => candidate.key === key && !candidate.answer);
    if (!entry) {
      entry = { ...ask, id: crypto.randomUUID(), askedAt: new Date(this.now()).toISOString(), key };
      this.#pending.set(entry.id, entry);
      const stale = [...this.#pending.values()].filter((candidate) => !candidate.answer && candidate !== entry);
      for (const old of stale.slice(0, Math.max(0, this.#pending.size - MAX_PENDING))) this.#pending.delete(old.id);
    }
    const waiting = entry;
    return new Promise((resolve) => {
      const give = () => finish("waiting");
      const finish = (answer: PermitAnswer) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", give);
        waiting.answer = undefined;
        resolve(answer);
      };
      const timer = setTimeout(give, waitMs);
      signal.addEventListener("abort", give, { once: true });
      waiting.answer = (allow) => finish(allow ? "allowed" : "denied");
    });
  }

  decide(id: string, allow: boolean): boolean {
    const entry = this.#pending.get(id);
    if (!entry) return false;
    this.#pending.delete(id);
    if (entry.answer) entry.answer(allow);
    else if (allow) this.#granted.set(entry.key, [...(this.#granted.get(entry.key) ?? []), this.now() + GRANT_MS]);
    return true;
  }
}
