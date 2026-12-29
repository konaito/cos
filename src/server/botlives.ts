import type { RunStatus } from "../shared/protocol.ts";
import type { Policy } from "./access.ts";
import { currentPolicy, type TurnResult } from "./claude.ts";
import type { Config } from "./config.ts";
import { botContract, ownPlace } from "./contract.ts";
import type { CrewClaims } from "./crewclaims.ts";
import { finalReport, notStartedReport, noticeText, oneLine, stillRunningText, type Ending } from "./crewtext.ts";
import { managerDesk, mayLead, type Lead } from "./desk.ts";
import { floorOf, type Floor } from "./floor.ts";
import type { Journal } from "./journal.ts";
import type { FinishedJob } from "./ledger.ts";
import { letter } from "./mail.ts";
import type { Life, Member, Members } from "./members.ts";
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

  resume(member: Member, earlier?: string): string | undefined {
    // earlier があるのは、終わり際に届いた文を読む続きで、前の見込みのまま。
    const estimate = earlier === undefined ? this.journal.estimate(member.record.bot, true) : undefined;
    this.journal.append({ kind: "job_resumed", jobId: member.record.id, estimate });
    return this.bringUp(member, earlier);
  }

  // 始められなかったときは、終わりを記録して、その報告を返す。earlier は、直前の番の報告。
  bringUp(member: Member, earlier?: string): string | undefined {
    const { record } = member;
    member.quiet = false;
    record.status = "running";
    record.stopped = undefined;
    const ended = Promise.withResolvers<void>();
    let life: Life;
    try {
      const claims = this.claims.of(member);
      life = { abort: new AbortController(), policy: currentPolicy(this.config), claims, startedAt: Date.now(), wake: () => {}, ended: ended.promise };
    } catch (error) {
      // 定義や設定を読めないとき。始まったと書いたままにすると、動いているように見え続ける。
      const reply = notStartedReport(member, error, earlier);
      record.status = "error";
      member.inbox = [];
      this.journal.append({ kind: "job_finished", jobId: record.id, botId: record.bot, status: "error", reply, durationMs: 0 });
      this.members.save();
      if (record.parentId === undefined) this.front.botNotStarted();
      return reply;
    }
    member.life = life;
    this.members.save();
    void this.#live(member, life)
      .catch((error) => console.error(`bot ${record.id} の後始末に失敗した: ${String(error)}`))
      .finally(() => {
        // 後片付けの中で続きから動かしたときは、新しい方を残す。
        if (member.life === life) member.life = undefined;
        ended.resolve();
      });
  }

  // bot 1体の始まりから終わりまで。受信箱が空で、下の bot も動いていなければ終わる。
  async #live(member: Member, life: Life): Promise<void> {
    const { record } = member;
    const { signal } = life.abort;
    const timer = setTimeout(() => life.abort.abort("timeout"), this.config.timeoutMs);
    const ending: Ending = { status: "done", detail: "", text: "" };
    const cut = (status: RunStatus, detail: string) => Object.assign(ending, { status, detail });
    try {
      this.turns.prepare();
      if (record.parentId === undefined) await this.claims.releaseLeftovers();
      const begun = this.#floor.runs.begin({ id: record.id, bot: record.bot }, life.policy);
      const rules = `${botContract(this.config, this.config.tracker ? life.claims.id : undefined)}\n\n${ownPlace(this.config.space, life.policy, record, begun)}`;
      let turnsLeft = life.policy.agents.find((agent) => agent.name === record.bot)?.maxTurns ?? this.config.maxTurns;
      for (;;) {
        if (member.inbox.length === 0) {
          if (!this.members.children(record.id).some((child) => child.life)) break;
          await this.#awaitMail(life);
          continue;
        }
        if (turnsLeft <= 0) {
          cut("max_turns", "ターン数の上限に達した");
          break;
        }
        const result = await this.#oneTurn(member, life, rules, turnsLeft);
        turnsLeft -= result.rounds;
        record.made = [...new Set([...record.made, ...result.made])];
        if (result.text !== "") ending.text = result.text;
        // 読まれなかった文は、続くなら次の回に渡し、止まるなら届いていないと数える。
        member.inbox.unshift(...result.unread);
        this.members.save();
        if (result.status !== "done") {
          cut(result.status, result.detail ?? "");
          break;
        }
      }
    } catch (error) {
      if (!signal.aborted) cut("error", String(error));
      else if (signal.reason === "timeout") cut("timeout", "時間の上限に達したので止めた");
      else cut("aborted", "止められた");
    } finally {
      clearTimeout(timer);
    }
    await this.#retire(member, life, ending);
  }

  async #awaitMail(life: Life): Promise<void> {
    const { signal } = life.abort;
    signal.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const onAbort = () => reject(signal.reason);
    life.wake = resolve;
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await promise;
    } finally {
      signal.removeEventListener("abort", onAbort);
      life.wake = () => {};
    }
  }

  async #oneTurn(member: Member, life: Life, rules: string, maxTurns: number): Promise<TurnResult> {
    const { record } = member;
    const { signal } = life.abort;
    const jobId = record.id;
    await this.turns.needRecord(record.sessionId);
    member.waitingForSlot = true;
    return this.#floor.slots.use(jobId, { signal }, async () => {
      member.waitingForSlot = false;
      const { policy, claims } = life;
      const letters = member.inbox.splice(0);
      member.handed = [...letters];
      return this.turns.run({
        bot: record.bot,
        id: jobId,
        policy,
        claims,
        desk: mayLead(record.bot, policy) ? managerDesk(record.bot, policy, this.leadOf(jobId, () => policy)) : undefined,
        rules,
        maxTurns,
        letters,
        more: () => {
          const added = member.inbox.splice(0);
          member.handed.push(...added);
          return added;
        },
        onRead: (read) => {
          member.handed = member.handed.filter((sent) => !read.some(({ id }) => id === sent.id));
          this.members.save();
        },
        resume: record.sessionId,
        signal,
        onEvent: (event) => {
          if (event.kind === "text") member.doing = oneLine(event.text);
          else if (event.kind === "tool_call") member.doing = `${event.name} ${oneLine(JSON.stringify(event.input), 160)}`;
          if (event.kind === "text" || event.kind === "text_delta" || event.kind === "tool_call" || event.kind === "tool_result") this.journal.emit({ ...event, jobId });
        },
        onSession: ({ sessionId }) => {
          record.sessionId = sessionId;
          member.handed = member.handed.filter((sent) => !letters.includes(sent));
          this.members.save();
        },
      });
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
        failures.push(`${what}に失敗した: ${String(error)}`);
      }
    };
    await tidy("下の bot を止めるの", () => Promise.all(this.members.children(record.id).filter((child) => child.life).map((child) => this.stop(child, true))));
    if (life.policy.is(record.bot, "verify")) await tidy("合格の控えの記録", () => this.#floor.approvals.record(ending.status === "done" ? ending.text : ending.text.replaceAll("判定", "途中")));
    await tidy("後片付け", () => this.#floor.runs.end(record.id));
    await tidy("issue の担当の片付け", async () => {
      life.claims.botEnded(record.id);
      const left = this.claims.ownedBy(record, life.claims) ? await life.claims.releaseAll() : [];
      if (left.length > 0) this.journal.append({ kind: "text", text: `issue の担当を外せなかった: ${left.join("、")}。次にこの会話で bot を立てたときか、サーバーを立てたときに、もう一度外す`, jobId: record.id });
    });
    const job = this.#finish(member, life, ending.status, finalReport(member, ending, failures));
    if (job && !member.quiet) this.#report(member, job);
  }

  // 終わりを書く。終わり際に届いた指示があれば続きから動かし、そのときは何も返さない。
  #finish(member: Member, life: Life, status: RunStatus, reply: string): FinishedJob | undefined {
    const { record } = member;
    const job: FinishedJob = { jobId: record.id, botId: record.bot, title: record.title, status, reply, durationMs: Date.now() - life.startedAt };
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
