export type ClaimResult = { code: number; text: string };
type ClaimRunner = (args: string[]) => Promise<ClaimResult>;

export const ALREADY_TAKEN = 2;

const RELEASE_TRIES = 3;
// CLI の中の gh の待ちを、何回か足しても超えない長さ。
const CLAIM_TIMEOUT_MS = 180_000;

// 台帳の設定が無ければ、取る担当も外す担当も無い。
export function claimRunner(script: string | undefined, cwd: string): ClaimRunner {
  if (script === undefined) return async () => ({ code: 0, text: "" });
  return async (args) => {
    const proc = Bun.spawn([process.execPath, script, ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: CLAIM_TIMEOUT_MS });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, text: [out, err].map((text) => text.trim()).filter((text) => text !== "").join("\n") };
  };
}

// サーバーの中で、いまどの仕事がどの issue を持っているか。台帳の確かめと書き込みの間に、別の仕事が割り込むのを防ぐ。
export type ClaimBoard = Map<string, Claims>;

// 更新のために止めた仕事が持つ担当。sessions は、取った bot とその担当の組。
export type HeldClaims = { id: string; sessions: { session: string; bot?: string }[]; unsure: string[] };

const takenBy = (issue: string, who: string): ClaimResult => ({ code: ALREADY_TAKEN, text: `${issue} は、いま${who}が担当しています` });

// 1通の依頼で取った担当。取るのも外すのもサーバーが行い、bot が途中で止まっても外せるようにする。
export class Claims {
  readonly #taken = new Map<string, Promise<ClaimResult>>();
  readonly #held: Set<string>;
  // 取った bot。終わった bot は消し、直しを頼まれた次の bot が続きを持てるようにする。
  readonly #holders = new Map<string, string | undefined>();
  // 取れたと分かっている担当。取っている途中の分は入れない。
  readonly #confirmed = new Set<string>();
  #closed = false;

  constructor(
    readonly id: string,
    private readonly run: ClaimRunner,
    private readonly persist: (sessions: string[]) => void,
    leftovers: string[] = [],
    private readonly retryMs = 3000,
    private readonly board: ClaimBoard = new Map(),
  ) {
    this.#held = new Set(leftovers);
  }

  // issue ごとにセッションを分けると、台帳がセッションごとに1つのファイルを読み書きする作りでも、同時に取った記録が消えず、
  // 外し直しがほかの issue に及ばない。
  sessionOf(repo: string, number: number): string {
    return `${this.id}:${repo.split("/").at(-1)!.toLowerCase()}-${number}`;
  }

  async claim(repo: string, number: number, bot?: string): Promise<ClaimResult> {
    if (this.#closed) return { code: 1, text: "このメッセージの処理はもう終わっているので、担当は取りません" };
    const session = this.sessionOf(repo, number);
    const issue = `${repo.toLowerCase()}#${number}`;
    const owner = this.board.get(issue);
    if (owner && owner !== this) return takenBy(issue, "別の仕事");
    const before = this.#taken.get(session);
    if (before) {
      const holder = this.#holders.get(session);
      if (holder !== undefined && holder !== bot) return takenBy(issue, "同じメッセージで起動した別の bot ");
      this.#holders.set(session, bot);
      return before;
    }
    this.board.set(issue, this);
    this.#holders.set(session, bot);
    this.#hold(session);
    const taking = this.#run(["claim", `${repo}#${number}`, "--session", session]);
    this.#taken.set(session, taking);
    const result = await taking;
    if (result.code === 0) this.#confirmed.add(session);
    else {
      this.#taken.delete(session);
      this.#holders.delete(session);
      this.board.delete(issue);
    }
    if (result.code === ALREADY_TAKEN) this.#drop(session);
    return result;
  }

  botEnded(bot: string): void {
    for (const [session, holder] of this.#holders) if (holder === bot) this.#holders.set(session, undefined);
  }

  // 担当を外さずに手放す。続きを動かすときに resume で受け取る。
  suspend(): HeldClaims {
    this.#closed = true;
    for (const [issue, owner] of this.board) if (owner === this) this.board.delete(issue);
    const sessions = [...this.#held].filter((session) => this.#confirmed.has(session)).map((session) => ({ session, bot: this.#holders.get(session) }));
    return { id: this.id, sessions, unsure: [...this.#held].filter((session) => !this.#confirmed.has(session)) };
  }

  // 取れたと分かっている担当は、台帳に聞き直さない。ほかの担当は、取り直しか、終わりの片付けに任せる。
  resume({ sessions, unsure }: HeldClaims): void {
    for (const { session, bot } of sessions) {
      this.#held.add(session);
      this.#confirmed.add(session);
      this.#taken.set(session, Promise.resolve({ code: 0, text: "" }));
      this.#holders.set(session, bot);
    }
    for (const session of unsure) this.#held.add(session);
  }

  // 外せなかったセッションを返す。残った分は控えに残り、次の機会に外し直す。
  async releaseAll(): Promise<string[]> {
    this.#closed = true;
    await Promise.all(this.#taken.values());
    await Promise.all([...this.#held].map((session) => this.#release(session)));
    for (const [issue, owner] of this.board) if (owner === this) this.board.delete(issue);
    return [...this.#held];
  }

  async #release(session: string): Promise<void> {
    for (let i = 1; i <= RELEASE_TRIES; i++) {
      if ((await this.#run(["release", "--session", session])).code === 0) return this.#drop(session);
      if (i < RELEASE_TRIES) await Bun.sleep(this.retryMs * i);
    }
  }

  #run(args: string[]): Promise<ClaimResult> {
    return this.run(args).catch((error) => ({ code: 1, text: String(error) }));
  }

  #hold(session: string): void {
    this.#held.add(session);
    this.persist([...this.#held]);
  }

  #drop(session: string): void {
    this.#held.delete(session);
    this.persist([...this.#held]);
  }
}
