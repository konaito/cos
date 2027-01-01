import type { RunStatus } from "../shared/protocol.ts";
import type { Policy } from "./access.ts";
import { lifeTurnsOf } from "./agents.ts";
import { currentPolicy, type TurnResult } from "./claude.ts";
import type { Config } from "./config.ts";
import { botContract, ownPlace } from "./contract.ts";
import type { CrewClaims } from "./crewclaims.ts";
import { finalReport, notStartedReport, noticeText, oneLine, RESUME_TEXT, stillRunningText, type Ending } from "./crewtext.ts";
import { managerDesk, mayLead, type Lead } from "./desk.ts";
import { floorOf, type Floor } from "./floor.ts";
import { PAUSED, type Pause } from "./gate.ts";
import type { Journal } from "./journal.ts";
import type { FinishedJob } from "./ledger.ts";
import { letter } from "./mail.ts";
import type { Life, Member, Members, PausedBot } from "./members.ts";
import type { Picked } from "./models.ts";
import type { Replies } from "./replies.ts";
import type { Turns } from "./turns.ts";

// bot を1体ずつ動かす。それぞれ別のセッション（別のプロセス）で動き、受信箱に文が届くたびに続きから動く。
export class BotLives {
  readonly #floor: Floor;

  constructor(
    private readonly config: Config,
    private readonly journal: Journal,
    private readonly turns: Turns,
    private readonly members: Members,
    private readonly claims: CrewClaims,
    private readonly front: Pick<Replies, "botNotStarted" | "botEnded">,
    private readonly leadOf: (jobId: string, policy: () => Policy) => Lead,
  ) {
    this.#floor = floorOf(config);
  }

  async stop(member: Member, quiet: boolean): Promise<void> {
    const { life } = member;
    if (!life) return;
    member.quiet = quiet;
    member.record.stopped = true;
    this.members.save();
    life.abort.abort("aborted");
    await life.ended;
  }

  // 更新のために止めてある bot を、動かさずに終わらせる。後片付けは、動いている bot を止めたときと同じにする。
  stopPaused(member: Member, quiet: boolean): void {
    this.bringUp(member, undefined, true);
    member.quiet = quiet;
    member.record.stopped = true;
    this.members.save();
  }

  resume(member: Member, earlier?: string): string | undefined {
    // earlier があるのは、終わり際に届いた文を読む続きで、前の見込みのまま。
    const estimate = earlier === undefined ? this.journal.estimate(member.record.bot, true) : undefined;
    this.journal.append({ kind: "job_resumed", jobId: member.record.id, estimate });
    return this.bringUp(member, earlier);
  }

  // 始められなかったときは、終わりを記録して、その報告を返す。earlier は、直前の番の報告。
  bringUp(member: Member, earlier?: string, stopping = false): string | undefined {
    const { record } = member;
    const { paused } = record;
    record.paused = undefined;
    member.quiet = false;
    record.status = "running";
    record.stopped = undefined;
    const ended = Promise.withResolvers<void>();
    let life: Life;
    try {
      const policy = currentPolicy(this.config);
      // 消した bot を続きから動かすと、定義の無い claude が立つ。
      if (!stopping && !policy.agents.some((agent) => agent.name === record.bot && agent.loadable)) throw new Error(`${record.bot} の定義が無い（消されたか、読めない）`);
      const claims = this.claims.of(member, paused?.claims);
      life = { abort: new AbortController(), policy, claims, startedAt: this.journal.now() - (paused?.ranMs ?? 0), wake: () => {}, ended: ended.promise };
    } catch (error) {
      // 定義や設定を読めないとき。始まったと書いたままにすると、動いているように見え続ける。
      const reply = notStartedReport(member, error, earlier ?? (paused?.text || undefined));
      record.status = "error";
      member.inbox = [];
      this.journal.append({ kind: "job_finished", jobId: record.id, botId: record.bot, status: "error", reply, durationMs: 0 });
      this.members.save();
      if (record.parentId === undefined) this.front.botNotStarted();
      return reply;
    }
    if (stopping) life.abort.abort("aborted");
    member.life = life;
    this.members.save();
    void this.#live(member, life, paused)
      .catch((error) => console.error(`bot ${record.id} の後始末に失敗した: ${String(error)}`))
      .finally(() => {
        // 後片付けの中で続きから動かしたときは、新しい方を残す。
        if (member.life === life) member.life = undefined;
        ended.resolve();
      });
  }

  // bot 1体の始まりから終わりまで。受信箱が空で、下の bot も動いていなければ終わる。
  async #live(member: Member, life: Life, before?: PausedBot): Promise<void> {
    const { record } = member;
    const { signal } = life.abort;
    const { pause } = this.#floor.gate;
    const ending: Ending = { status: "done", detail: "", text: before?.text ?? "" };
    let spent = before?.spent ?? 0;
    let turnRest = before?.turnRest;
    let paused = false;
    const cut = (status: RunStatus, detail: string) => Object.assign(ending, { status, detail });
    try {
      this.turns.prepare();
      if (record.parentId === undefined && !pause.asked.aborted) await this.claims.releaseLeftovers();
      const begun = this.#floor.runs.begin({ id: record.id, bot: record.bot, resumed: before !== undefined }, life.policy);
      const rules = `${botContract(this.config, this.config.tracker ? life.claims.id : undefined)}\n\n${ownPlace(this.config.space, life.policy, record, begun, this.config.agentsDir)}`;
      const perTurn = life.policy.agents.find((agent) => agent.name === record.bot)?.maxTurns ?? this.config.maxTurns;
      const perLife = lifeTurnsOf(perTurn);
      const picked = await this.turns.pick(record.bot, life.policy);
      for (;;) {
        signal.throwIfAborted();
        const waiting = this.members.children(record.id).some((child) => this.members.isRunning(child.record.id));
        if (member.inbox.length === 0 && !waiting) break;
        pause.asked.throwIfAborted();
        if (member.inbox.length === 0) {
          await this.#awaitMail(life, pause);
          continue;
        }
        // 新しい文で起きた番は数え直す。更新で切れた番の続きだけなら、その番の残りを使う。
        const wanted = member.inbox.every(({ text }) => text === RESUME_TEXT) ? (turnRest ?? perTurn) : perTurn;
        const budget = Math.min(wanted, perLife - spent);
        const exhausted = budget < wanted ? `ターン数の上限（合計で最大${perLife}ターン）に達しました` : `ターン数の上限（1回の作業で最大${perTurn}ターン）に達しました`;
        if (budget <= 0) {
          cut("max_turns", exhausted);
          break;
        }
        const result = await this.#oneTurn(member, life, { rules, picked }, budget, pause);
        spent += result.rounds;
        turnRest = result.paused ? budget - result.rounds : undefined;
        record.made = [...new Set([...record.made, ...result.made])];
        // 途中で止めた番の文は、報告にも合否の判定にもならない。
        if (result.text !== "" && !result.paused) ending.text = result.text;
        // 読まれなかった文は、続くなら次の回に渡し、止まるなら届いていないと数える。
        const read = result.sessionId !== undefined && result.unread.length < result.handed;
        member.inbox.unshift(...(result.paused && read ? [letter(RESUME_TEXT)] : []), ...result.unread);
        this.members.save();
        if (result.paused) throw PAUSED;
        if (result.status !== "done") {
          cut(result.status, result.status === "max_turns" ? exhausted : (result.detail ?? ""));
          break;
        }
      }
    } catch (error) {
      if (error === PAUSED && !signal.aborted) paused = true;
      else if (!signal.aborted) cut("error", String(error));
      else cut("aborted", "停止されました");
    }
    if (paused) this.#suspend(member, life, { ranMs: Math.max(0, this.journal.now() - life.startedAt), spent, turnRest, text: ending.text });
    else await this.#retire(member, life, ending);
  }

  // 終わりを書かず、担当、記憶の写し、worktree も片付けずに止める。後回しが解けたか、サーバーを立て直したら、続きから動く。
  #suspend(member: Member, life: Life, state: PausedBot): void {
    const { record } = member;
    record.paused = this.claims.ownedBy(record, life.claims) ? { ...state, claims: life.claims.suspend() } : state;
    member.life = undefined;
    member.doing = "";
    if (this.#floor.gate.holding) this.members.unstarted.add(record.id);
    this.members.save();
    if (!this.#floor.gate.holding) this.bringUp(member);
  }

  async #awaitMail(life: Life, { asked }: Pause): Promise<void> {
    const { signal } = life.abort;
    signal.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const either = AbortSignal.any([signal, asked]);
    const onAbort = () => reject(either.reason);
    life.wake = resolve;
    either.addEventListener("abort", onAbort, { once: true });
    try {
      await promise;
    } finally {
      either.removeEventListener("abort", onAbort);
      life.wake = () => {};
    }
  }

  async #oneTurn(member: Member, life: Life, { rules, picked }: { rules: string; picked?: Picked }, maxTurns: number, pause: Pause): Promise<TurnResult & { handed: number }> {
    const { record } = member;
    const { signal } = life.abort;
    const jobId = record.id;
    await this.turns.needRecord(record.sessionId);
    member.waitingForSlot = true;
    return this.#floor.slots.use(jobId, { signal: AbortSignal.any([signal, pause.asked]) }, async () => {
      member.waitingForSlot = false;
      const { policy, claims } = life;
      const letters = member.inbox.splice(0);
      member.handed = [...letters];
      let handed = letters.length;
      const result = await this.turns.run({
        bot: record.bot,
        id: jobId,
        policy,
        claims,
        desk: mayLead(record.bot, policy) ? managerDesk(this.config, record.bot, policy, this.leadOf(jobId, () => policy)) : undefined,
        rules,
        picked,
        maxTurns,
        letters,
        more: () => {
          const added = member.inbox.splice(0);
          member.handed.push(...added);
          handed += added.length;
          return added;
        },
        onRead: (read) => {
          member.handed = member.handed.filter((sent) => !read.some(({ id }) => id === sent.id));
          this.members.save();
        },
        resume: record.sessionId,
        threads: record.threads,
        signal,
        pause,
        onEvent: (event) => {
          if (event.kind === "text") member.doing = oneLine(event.text);
          else if (event.kind === "tool_call") member.doing = `${event.name} ${oneLine(JSON.stringify(event.input), 160)}`;
          if (event.kind === "text" || event.kind === "text_delta" || event.kind === "tool_call" || event.kind === "tool_result") this.journal.emit({ ...event, jobId });
        },
        onSession: ({ sessionId, provider }) => {
          if (provider === undefined) record.sessionId = sessionId;
          else record.threads = { ...record.threads, [provider]: sessionId };
          member.handed = member.handed.filter((sent) => !letters.includes(sent));
          this.members.save();
        },
      });
      return { ...result, handed };
    }).finally(() => {
      member.handed = [];
      member.waitingForSlot = false;
    });
  }

  async #retire(member: Member, life: Life, ending: Ending): Promise<void> {
    const { record } = member;
    // 片付けが1つ失敗しても、残りと job_finished は続ける。ここで抜けると、bot が終わらないままになる。
    const failures: string[] = [];
    const tidy = async (what: string, run: () => unknown) => {
      try {
        await run();
      } catch (error) {
        failures.push(`${what}に失敗しました: ${String(error)}`);
      }
    };
    await tidy("配下の bot の停止", () => Promise.all(this.members.children(record.id).filter((child) => child.life).map((child) => this.stop(child, true))));
    if (life.policy.is(record.bot, "verify")) await tidy("合格の記録の保存", () => this.#floor.approvals.record(ending.status === "done" ? ending.text : ending.text.replaceAll("判定", "途中")));
    await tidy("後片付け", () => this.#floor.runs.end(record.id));
    await tidy("issue の担当の解除", async () => {
      life.claims.botEnded(record.id);
      const left = this.claims.ownedBy(record, life.claims) ? await life.claims.releaseAll() : [];
      if (left.length > 0) this.journal.append({ kind: "text", text: `issue の担当を外せませんでした: ${left.join("、")}。次にこの会話で bot を起動したときか、サーバーを起動したときに、もう一度外します`, jobId: record.id });
    });
    const job = this.#finish(member, life, ending.status, finalReport(member, ending, failures));
    if (job && !member.quiet) this.#report(member, job);
  }

  // 終わりを書く。終わり際に届いた指示があれば続きから動かし、そのときは何も返さない。
  #finish(member: Member, life: Life, status: RunStatus, reply: string): FinishedJob | undefined {
    const { record } = member;
    const job: FinishedJob = { jobId: record.id, botId: record.bot, title: record.title, status, reply, durationMs: Math.max(0, this.journal.now() - life.startedAt) };
    record.status = status;
    member.life = undefined;
    member.doing = "";
    this.journal.append({ kind: "job_finished", jobId: job.jobId, botId: job.botId, status, reply, durationMs: job.durationMs });
    this.members.save();
    if (member.inbox.length > 0 && status === "done") {
      const failed = this.resume(member, reply);
      if (failed === undefined) return undefined;
      Object.assign(job, { status: "error", reply: failed });
    }
    member.inbox = [];
    return job;
  }

  #report({ record }: Member, job: FinishedJob): void {
    if (record.parentId === undefined) return this.front.botEnded();
    const parent = this.members.get(record.parentId);
    if (!parent) return;
    // 立てた側が止まっていれば、続きから動かしたときに届くように残す。
    parent.inbox.push(letter(noticeText([job], stillRunningText(this.members, record.parentId))));
    this.members.save();
    parent.life?.wake();
  }
}
