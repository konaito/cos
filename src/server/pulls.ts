import { clockOf, countGh, headerOf, seeCore } from "./ghlimit.ts";
import type { Command } from "./probe.ts";

// 画面に出すための PR の読み取り。REST の条件付き読み取りを使う。
// hook が書き手の確認に使う GraphQL の枠を減らさず、変化が無ければ（304）REST の枠も減らない。

export type Pull = { url: string; state: "OPEN" | "MERGED" | "CLOSED"; headRefOid: string };
type Listed = Pull & { repo: string; number: number; ref: string; updated: string };

// 同じリポジトリの更新順の一覧は、この間隔より短くは読み直さない。
const SNAPSHOT_MS = 30_000;
// ブランチごとの読み取りは、一覧で更新を拾えるので、たまにだけ読み直す。
const LOOKUP_MS = 60 * 60_000;
// REST の残りがこれを下回ったら、表示の読み取りを戻る時刻まで控える。
const RESERVE = 1000;
const PAGE = 100;

// 上限で読まなかった。失敗と区別する。mark は、そのとき手元にあったコミットと変更の指紋。
export class Deferred extends Error {
  constructor(
    message: string,
    readonly mark?: string,
  ) {
    super(message);
  }
}

function listedOf(repo: string, value: unknown): Listed {
  const pull = value as { number?: unknown; html_url?: unknown; state?: unknown; merged_at?: unknown; updated_at?: unknown; head?: { sha?: unknown; ref?: unknown } } | null;
  const { number, html_url, state, merged_at, updated_at, head } = pull ?? {};
  if (typeof number !== "number" || typeof html_url !== "string" || (state !== "open" && state !== "closed") || typeof head?.sha !== "string" || typeof head.ref !== "string") {
    throw new Error("gh の返事を解釈できません");
  }
  return { repo, number, url: html_url, state: merged_at ? "MERGED" : state === "open" ? "OPEN" : "CLOSED", headRefOid: head.sha, ref: head.ref, updated: String(updated_at ?? "") };
}

type Asked = { at: number; answer: Promise<void> };

export class Pulls {
  readonly #known = new Map<string, Listed>();
  readonly #asked = new Map<string, Asked>();
  readonly #etags = new Map<string, string>();
  // 一度でも読めた問い合わせ。控えている間は、手元の内容で答える。
  readonly #read = new Set<string>();
  readonly #newest = new Map<string, string>();
  #pausedUntil = 0;

  constructor(
    private readonly command: Command,
    private readonly now: () => number = Date.now,
    private readonly owner?: string,
  ) {}

  async ofBranch(repo: string, branch: string): Promise<Pull[]> {
    const name = repo.toLowerCase();
    await this.#snapshot(name);
    // 持ち主の fork から出した PR は、head の持ち主がリポジトリと違う。
    const owners = new Set([name.split("/")[0]!, ...(this.owner ? [this.owner.toLowerCase()] : [])]);
    for (const owner of owners) await this.#lookup(name, `repos/${name}/pulls?head=${owner}:${encodeURIComponent(branch)}&state=all&per_page=${PAGE}`);
    return [...this.#known.values()].filter((pull) => pull.repo === name && pull.ref === branch);
  }

  async one(repo: string, number: number): Promise<Pull> {
    const name = repo.toLowerCase();
    const key = `${name}#${number}`;
    await this.#snapshot(name);
    if (!this.#known.has(key)) await this.#lookup(name, `repos/${name}/pulls/${number}`);
    const pull = this.#known.get(key);
    if (!pull) throw new Error("gh の返事を解釈できません");
    return pull;
  }

  #snapshot(repo: string): Promise<void> {
    const path = `repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=${PAGE}`;
    return this.#once(path, SNAPSHOT_MS, (listed) => {
      const last = this.#newest.get(repo);
      // 前に見たより後の更新だけで1ページが埋まったら、間の更新を見ていないので、手元の分を捨てて読み直す。
      if (last !== undefined && listed.length === PAGE && listed.every((pull) => pull.updated > last)) this.#forget(repo, path);
      if (listed[0]) this.#newest.set(repo, listed[0].updated);
    }, repo);
  }

  #lookup(repo: string, path: string): Promise<void> {
    return this.#once(path, LOOKUP_MS, () => {}, repo);
  }

  #forget(repo: string, keep: string): void {
    for (const [key, pull] of this.#known) if (pull.repo === repo) this.#known.delete(key);
    for (const map of [this.#asked, this.#etags, this.#read]) {
      for (const path of map.keys()) if (path !== keep && path.startsWith(`repos/${repo}/`)) map.delete(path);
    }
  }

  // 同時の問い合わせは相乗りする。失敗も SNAPSHOT_MS の間は同じ答えを返し、続けて打たない。
  #once(path: string, keep: number, seen: (listed: Listed[]) => void, repo: string): Promise<void> {
    const asked = this.#asked.get(path);
    if (asked && this.now() - asked.at < keep) return asked.answer;
    if (this.now() < this.#pausedUntil) return this.#read.has(path) ? Promise.resolve() : Promise.reject(this.#deferred());
    const entry: Asked = { at: this.now(), answer: Promise.resolve() };
    // 一覧の1回の失敗で、同じリポジトリの全部が確かめられないにならないように、1回だけ打ち直す。
    entry.answer = this.#request(path)
      .catch((error) => (error instanceof Deferred ? Promise.reject(error) : this.#request(path)))
      .then((body) => {
        if (body !== undefined) {
          const answer: unknown = JSON.parse(body);
          const listed = (Array.isArray(answer) ? answer : [answer]).map((value) => listedOf(repo, value));
          seen(listed);
          for (const pull of listed) {
            const key = `${repo}#${pull.number}`;
            if ((this.#known.get(key)?.updated ?? "") <= pull.updated) this.#known.set(key, pull);
          }
        }
        this.#read.add(path);
      })
      .catch((error) => {
        if (error instanceof Deferred) {
          this.#asked.delete(path);
          if (this.#read.has(path)) return;
        } else {
          this.#etags.delete(path);
          entry.at = this.now() - keep + SNAPSHOT_MS;
        }
        throw error;
      });
    this.#asked.set(path, entry);
    return entry.answer;
  }

  #deferred(): Deferred {
    return new Deferred(`GitHub の API の上限で確かめていません（${clockOf(this.#pausedUntil)}に解けます）`);
  }

  // 返すのは本文。前に読んだときから変わっていなければ undefined。
  async #request(path: string): Promise<string | undefined> {
    const etag = this.#etags.get(path);
    const { code, stdout, stderr } = await this.command(["gh", "api", "-i", path, ...(etag ? ["-H", `If-None-Match: ${etag}`] : [])]);
    const split = /\r?\n\r?\n/.exec(stdout);
    const head = split ? stdout.slice(0, split.index) : stdout;
    const body = split ? stdout.slice(split.index + split[0].length) : "";
    const status = Number(/^HTTP\/[\d.]+ (\d{3})/.exec(head)?.[1]);
    const remaining = headerOf(head, "x-ratelimit-remaining");
    const resetAt = Number(headerOf(head, "x-ratelimit-reset")) * 1000;
    const unchanged = status === 304 && etag !== undefined;
    countGh(unchanged ? "表示の REST（変化なし）" : "表示の REST");
    if (remaining !== undefined && resetAt) {
      seeCore(remaining, resetAt);
      if (Number(remaining) < RESERVE) this.#pausedUntil = Math.max(this.#pausedUntil, resetAt);
    }
    // gh は 304 でも終了コード1を返す。
    if (unchanged) return undefined;
    if (status === 200 && code === 0) {
      const next = headerOf(head, "etag");
      if (next) this.#etags.set(path, next);
      return body;
    }
    const retry = Number(headerOf(head, "retry-after"));
    if ((status === 403 || status === 429) && (remaining === "0" || retry > 0 || /rate limit/i.test(`${body}\n${stderr}`))) {
      this.#pausedUntil = Math.max(this.#pausedUntil, retry > 0 ? this.now() + retry * 1000 : remaining === "0" && resetAt ? resetAt : this.now() + 60_000);
      throw this.#deferred();
    }
    throw new Error(`gh が失敗しました: ${(stderr || body || `終了コード ${code}`).split("\n")[0]!.slice(0, 160)}`);
  }
}
