export type ClaimResult = { code: number; text: string };
export type ClaimRunner = (args: string[]) => Promise<ClaimResult>;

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

// 1通の依頼で取った担当。取るのも外すのもサーバーが行い、bot が途中で止まっても外せるようにする。
export class Claims {
  readonly #taken = new Map<string, Promise<ClaimResult>>();
  readonly #held: Set<string>;
  #closed = false;

  constructor(
    readonly id: string,
    private readonly run: ClaimRunner,
    private readonly persist: (sessions: string[]) => void,
    leftovers: string[] = [],
    private readonly retryMs = 3000,
  ) {
    this.#held = new Set(leftovers);
  }

  // issue ごとにセッションを分けると、台帳がセッションごとに1つのファイルを読み書きする作りでも、同時に取った記録が消えず、
  // 外し直しがほかの issue に及ばない。
  sessionOf(repo: string, number: number): string {
    return `${this.id}:${repo.split("/").at(-1)!.toLowerCase()}-${number}`;
  }

  async claim(repo: string, number: number): Promise<ClaimResult> {
    if (this.#closed) return { code: 1, text: "この1通はもう終わっているので、担当を取らない" };
    const session = this.sessionOf(repo, number);
    const before = this.#taken.get(session);
    if (before) return before;
    this.#hold(session);
    const taking = this.#run(["claim", `${repo}#${number}`, "--session", session]);
    this.#taken.set(session, taking);
    const result = await taking;
    if (result.code !== 0) this.#taken.delete(session);
    if (result.code === ALREADY_TAKEN) this.#drop(session);
    return result;
  }

  // 外せなかったセッションを返す。残った分は控えに残り、次の機会に外し直す。
  async releaseAll(): Promise<string[]> {
    this.#closed = true;
    await Promise.all(this.#taken.values());
    await Promise.all([...this.#held].map((session) => this.#release(session)));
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
