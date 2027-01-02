import { attachedOf, BOT_MAKER, ENTRANCE_AGENT, type Attached, type RetrySource, type Said } from "../shared/protocol.ts";
import type { Policy } from "./access.ts";
import type { TurnRequest, TurnResult } from "./claude.ts";
import type { Config } from "./config.ts";
import { commandText, noticeText, RESUME_TEXT, RETRY_TEXT, stillRunningText } from "./crewtext.ts";
import { catalogOf, entranceDesk, type Lead, type Reply } from "./desk.ts";
import { floorOf } from "./floor.ts";
import type { CrewPorts, Journal } from "./journal.ts";
import { letter, type Letter } from "./mail.ts";
import type { Members } from "./members.ts";
import { NOTICE_HEAD } from "./notice.ts";
import { retryableOf } from "./retry.ts";
import type { Turns } from "./turns.ts";

// 持ち主が何も言わないまま、CoS が bot を立て続けることを止める。
const MAX_STARTS_PER_ASK = 30;

type Cause = "user" | "notices" | "carried" | "retry";
// 返事1回ぶんの材料。owned は、途中で足した持ち主の文。
// byOwner は、持ち主の文がこの返事に届いたか。CoS の手元の道具と bot-maker は、これが立つまで使えない。
// retried は、やり直しで渡し直した文と、やり直す前の返事の覚え。
type Draft = { cause: Cause; letters: Letter[]; byOwner: boolean; owned: Set<string>; retried?: { source: RetrySource; resent: Set<string> } };
type Result = Pick<TurnResult, "sessionId" | "status" | "detail" | "limit" | "turns" | "usage" | "unread" | "paused" | "provider">;

const restored = (said: Said[]) => said.map(({ text, images, files }) => letter(text, images, files));

export class Replies {
  #current?: { abort: AbortController; done: Promise<void> };
  #carried: Letter[] = [];
  // 終わった bot の知らせで CoS を起こすか。持ち主か CoS が自分で止めた bot では起こさない。
  #noticesWanted = false;
  #held = false;
  #startsLeft = MAX_STARTS_PER_ASK;
  // サーバーが止まって中断した bot がある間は、持ち主が次に送るまで、CoS は bot を動かさない。
  #noStarts = false;
  // 更新のために途中で止めた返事。続きを始めるまで残る。
  #paused?: { byOwner: boolean };
  #draft?: Draft;
  // 返事の始めに渡し、Claude Code が始まったと確かめていない文。知らせはログから戻るので入れない。
  #opening: Letter[] = [];

  constructor(
    private readonly config: Config,
    private readonly ports: CrewPorts,
    private readonly journal: Journal,
    private readonly turns: Turns,
    private readonly members: Members,
    private readonly leadOf: (policy: () => Policy) => Lead,
  ) {}

  get running(): boolean {
    return this.#current !== undefined;
  }

  get done(): Promise<void> | undefined {
    return this.#current?.done;
  }

  send(text: string, messageId: string, attached: Attached = {}): void {
    if (this.journal.ledger.seen.has(messageId)) return;
    this.journal.append({ kind: "user_queued", messageId, text, ...attachedOf(attached) });
    this.#held = false;
    this.save();
    this.pump();
  }

  cancel(messageId: string): boolean {
    if (!this.journal.ledger.waiting.has(messageId)) return false;
    this.journal.append({ kind: "user_canceled", messageId });
    return true;
  }

  stop(): boolean {
    this.#current?.abort.abort("aborted");
    if (this.running || !this.#paused || this.#held) return this.running;
    // 更新のために止めてある返事は、次に送るまで続けない。
    this.#held = true;
    this.save();
    return true;
  }

  // エラーで終わった返事を、同じ会話の続きから始め直す。できないときは理由を返す。
  async retry(seq: number): Promise<string | undefined> {
    const chosen = await this.turns.chosen();
    if (this.#current || this.journal.ledger.waiting.size > 0) return "次の返事が始まるので、やり直せません";
    if (floorOf(this.config).gate.holding) return "サーバーの更新の直前なので、少し待ってから押してください";
    const target = retryableOf(this.ports.log.read());
    if (target?.seq !== seq) return "この返事の後に会話が進んだので、やり直せません";
    // ほかのプロバイダーの会話には、前の返事で済んだ操作が無く、同じ操作をもう一度行いかねない。
    if (target.read && !(chosen && "refused" in chosen) && chosen?.provider !== target.provider) {
      return `この返事は ${target.provider ?? "cam"} で途中まで動いたので、プロバイダーを ${target.provider ?? "cam"} に戻してから押してください`;
    }
    this.#held = false;
    this.#start("retry", target);
    return undefined;
  }

  closeInterrupted(): void {
    const { ledger } = this.journal;
    if (!ledger.replyOpen || this.running) return;
    // 残す文は記録に書く。控えを作り直すと、途中の出来事からは読めない。
    const carried = ledger.holding;
    const left = carried.length > 0 ? { carried, ...(ledger.waiting.size === 0 ? { held: true as const } : {}) } : {};
    this.journal.append({ kind: "run_finished", status: "aborted", interrupted: true, detail: "サーバーが停止したので、返事が途中で終わりました", durationMs: 0, ...left });
  }

  restore(): void {
    const { again, left } = this.journal.ledger;
    const saved = this.ports.load().pending;
    this.#held = saved?.held ?? false;
    this.#noStarts = saved?.noStarts ?? false;
    this.#noticesWanted ||= saved?.noticesWanted ?? false;
    this.#startsLeft = saved?.startsLeft ?? MAX_STARTS_PER_ASK;
    this.#paused = saved?.paused;
    if (this.running) return;
    // Claude Code が始まる前に止まった返事の文は、記録に残っていない分だけを控えから足す。
    const recorded = [...again, ...left].map(({ text }) => text);
    this.#opening = (saved?.opening ?? []).filter(({ text }) => {
      const at = recorded.indexOf(text);
      if (at === -1) return true;
      recorded.splice(at, 1);
      return false;
    });
    // 途中で足した文はすぐ渡し直す。前の返事から引き継いだ分があるときは、持ち主が次に送るときに一緒に渡す。
    this.#carried = [...this.#opening, ...restored(again), ...restored(left)];
    this.#noticesWanted ||= this.#opening.length > 0 || again.length > 0;
  }

  save(): void {
    this.ports.save({ pending: { opening: this.#opening, noticesWanted: this.#noticesWanted, held: this.#held, noStarts: this.#noStarts, startsLeft: this.#startsLeft, paused: this.#paused } });
  }

  // CoS が bot を1体動かす前に、持ち主の1通ぶんの数から引く。動かせないときは、その理由を返す。
  spendStart(): Reply | undefined {
    if (this.#noStarts) return { ok: false, text: "動かしていない。サーバーが止まって中断した仕事がある。持ち主に伝えて、続けるかを聞く" };
    if (this.#startsLeft <= 0) return { ok: false, text: `動かしていない。持ち主の1通から続けて動かせる bot は、続きの分も合わせて${MAX_STARTS_PER_ASK}体まで。ここまでの結果を伝えて、続けるかを聞く` };
    this.#startsLeft--;
    return undefined;
  }

  // bot を作るきっかけは持ち主の依頼だけ。bot の報告と知らせだけで始まった返事では、bot-maker を動かさない。
  ownerOnly(bot: string): Reply | undefined {
    if (bot !== BOT_MAKER || this.#draft?.byOwner) return undefined;
    return { ok: false, text: `動かしていない。${BOT_MAKER} は、持ち主の文が入った返事でだけ動かせる。作るかを持ち主に聞く` };
  }

  botInterrupted(): void {
    this.#noticesWanted = true;
    this.#noStarts = true;
  }

  botNotStarted(): void {
    this.#noticesWanted = true;
  }

  // 持ち主のコマンドが終わった。持ち主が止めた分では CoS を起こさず、次の返事で知らせる。
  commandEnded(stopped: boolean): void {
    if (!stopped) this.#noticesWanted = true;
    this.save();
    this.pump();
  }

  botEnded(): void {
    this.#noticesWanted = true;
    this.save();
    this.pump();
  }

  pump(): void {
    if (this.#current || this.#held || floorOf(this.config).gate.holding) return;
    const cause = this.#nextCause();
    if (cause) this.#start(cause);
  }

  #start(cause: Cause, source?: RetrySource): void {
    const abort = new AbortController();
    const done = this.#reply(cause, abort, source)
      // 記録を書けないときなど。ここで落とすと、サーバーごと落ちる。続けて始めると同じ失敗をくり返すので、待つ。
      .catch((error) => {
        console.error(`返事の後処理に失敗した: ${String(error)}`);
        this.#held = true;
        try {
          if (this.journal.ledger.replyOpen) this.journal.append({ kind: "run_finished", status: "error", detail: `返事の後処理に失敗しました: ${String(error)}`, durationMs: 0 });
        } catch (again) {
          console.error(`返事の失敗を記録できなかった: ${String(again)}`);
        }
      })
      .finally(() => {
        this.#current = undefined;
        this.pump();
      });
    this.#current = { abort, done };
  }

  #nextCause(): Cause | undefined {
    const { waiting, unreported, unreportedCommands } = this.journal.ledger;
    if (waiting.size > 0) return "user";
    if (unreported.size + unreportedCommands.size > 0 && this.#noticesWanted) return "notices";
    return this.#carried.length > 0 && this.#noticesWanted ? "carried" : undefined;
  }

  async #reply(cause: Cause, abort: AbortController, source?: RetrySource): Promise<void> {
    const started = Date.now();
    const draft = source ? this.#gatherRetry(source) : this.#gather(cause);
    this.#draft = draft;
    const { pause } = floorOf(this.config).gate;
    let result: Result;
    try {
      const policy = this.turns.prepare();
      const { sessionId: resume, threads, catalog: told } = this.ports.load();
      await this.turns.needRecord(resume);
      const catalog = catalogOf(ENTRANCE_AGENT, policy);
      // 続きの会話では、start_bot の説明が会話を始めたときのまま残る（2026-12-28、2.1.358）。
      const update = resume !== undefined && told !== catalog ? letter(`${NOTICE_HEAD}立てられる bot が変わった。前の一覧は使わない。この会話で前に自分で答えた仕事でも、道具なしの短い仕事でなく、いまの一覧に説明が当たる bot があれば、その bot に渡す。いまの一覧:\n${catalog}`) : undefined;
      let profile = "";
      result = await this.turns.run(
        { ...this.#request(draft, policy, () => profile), letters: update ? [update, ...draft.letters] : draft.letters, resume, threads, signal: abort.signal, pause },
        (chosen) => {
          profile = chosen;
        },
      );
      const reached = update === undefined ? result.sessionId !== undefined : !result.unread.includes(update);
      // 一覧の知らせは Claude Code の続きの会話の物なので、ほかのプロバイダーに渡っても、伝えたことにしない。
      if (reached && result.provider === undefined) this.ports.save({ catalog });
      result = { ...result, unread: result.unread.filter((unread) => unread !== update) };
    } catch (error) {
      result = { status: "error", detail: String(error), unread: draft.letters };
    }
    this.#conclude(draft, result, Date.now() - started);
  }

  #gather(cause: Cause): Draft {
    const letters = this.#carried.splice(0);
    const draft: Draft = { cause, letters, byOwner: this.#paused?.byOwner ?? false, owned: new Set() };
    this.#paused = undefined;
    if (cause === "user") {
      this.#ownerSpoke();
      const taken = this.#takeUser(false)!;
      this.#opening = [...letters, taken];
      letters.push(...this.#takeNotices(true), taken);
    } else {
      this.#opening = [...letters];
      const notices = this.#takeNotices(false);
      if (notices.length === 0) this.journal.append({ kind: "notices", jobIds: [] });
      letters.push(...notices);
    }
    // 読まれずに次の返事へ持ち越した持ち主の文も数える。
    draft.byOwner ||= letters.some(({ owner }) => owner);
    this.save();
    return draft;
  }

  #gatherRetry(source: RetrySource): Draft {
    const letters = this.#carried.splice(0);
    // 読まれていない依頼は、残っている文をそのまま渡すだけでよい。
    if (source.read || letters.length === 0) letters.unshift(letter(RETRY_TEXT));
    const draft: Draft = { cause: "retry", letters, byOwner: source.byOwner || letters.some(({ owner }) => owner), owned: new Set(), retried: { source, resent: new Set(letters.map(({ id }) => id)) } };
    this.#opening = [...letters];
    letters.push(...this.#takeNotices(false, true));
    this.save();
    return draft;
  }

  #more(draft: Draft): Letter[] {
    const added: Letter[] = [];
    // 後回しの間は、新しい依頼も知らせも、いまの返事に足さない。
    if (floorOf(this.config).gate.holding) return added;
    for (let taken = this.#takeUser(true); taken; taken = this.#takeUser(true)) {
      this.#ownerSpoke();
      draft.owned.add(taken.id);
      added.push(taken);
    }
    return [...added, ...this.#takeNotices(true)];
  }

  #ownerSpoke(): void {
    this.#startsLeft = MAX_STARTS_PER_ASK;
    this.#noStarts = false;
  }

  #takeUser(during: boolean): Letter | undefined {
    const [entry] = this.journal.ledger.waiting;
    if (!entry) return undefined;
    const [messageId, { text, ...attached }] = entry;
    this.journal.append({ kind: "user", text, messageId, ...attachedOf(attached), ...(during ? { during } : {}) });
    return { ...letter(text, attached.images, attached.files), owner: true };
  }

  #takeNotices(during: boolean, retry = false): Letter[] {
    const jobs = [...this.journal.ledger.unreported.values()];
    const commands = [...this.journal.ledger.unreportedCommands.values()];
    this.#noticesWanted = false;
    if (!retry && jobs.length === 0 && commands.length === 0) return [];
    this.journal.append({ kind: "notices", jobIds: jobs.map((job) => job.jobId), ...(commands.length > 0 ? { commandIds: commands.map((command) => command.commandId) } : {}), ...(during ? { during } : {}), ...(retry ? { retry } : {}) });
    return [...(jobs.length > 0 ? [letter(noticeText(jobs, stillRunningText(this.members, undefined)))] : []), ...(commands.length > 0 ? [letter(commandText(commands))] : [])];
  }

  #request(draft: Draft, policy: Policy, profile: () => string): Pick<TurnRequest, "bot" | "policy" | "desk" | "byOwner" | "more" | "onRead" | "onEvent" | "onSession"> {
    return {
      bot: ENTRANCE_AGENT,
      policy,
      desk: entranceDesk(policy, this.leadOf(() => policy)),
      byOwner: () => draft.byOwner,
      more: () => this.#more(draft),
      // 途中で足した文は、読まれてから数える。足しただけで立てると、知らせを読んで決めた操作が通る。
      onRead: (read) => {
        draft.byOwner ||= read.some(({ owner }) => owner);
      },
      onEvent: (event) => this.journal.emit(event),
      onSession: ({ sessionId, model, agents, provider }) => {
        if (provider === undefined) {
          this.ports.save({ sessionId });
          this.ports.onLoaded?.(agents);
        } else this.ports.save({ threads: { ...this.ports.load().threads, [provider]: sessionId } });
        this.journal.append({ kind: "run_started", profile: profile(), model, ...(provider === undefined ? { sessionId } : {}), agents });
        this.#opening = [];
        this.save();
      },
    };
  }

  // 更新のために止めた返事を、続きから始められる形で閉じる。
  #setAside({ letters, byOwner }: Draft, { sessionId, status, detail, turns, usage, unread }: Result, durationMs: number): void {
    const read = sessionId !== undefined && letters.some((given) => !unread.includes(given));
    this.#carried = [...(read ? [letter(RESUME_TEXT)] : []), ...unread];
    this.#paused = { byOwner };
    this.#noticesWanted = true;
    this.#opening = [];
    this.journal.append({ kind: "run_finished", status, paused: true, detail, turns, usage, durationMs, carried: this.#carried.map(({ text, ...rest }) => ({ text, ...attachedOf(rest) })) });
    this.save();
  }

  #conclude(draft: Draft, result: Result, durationMs: number): void {
    if (result.paused) return this.#setAside(draft, result, durationMs);
    const { cause, letters, owned, retried } = draft;
    const { status, detail, limit, turns, usage, unread, sessionId, provider } = result;
    const { ledger } = this.journal;
    const opening = letters.at(-1);
    // 読まれなかった文は、次の返事で渡し直す。持ち主が止めた返事の、始まりの文と、やり直した依頼と知らせは渡し直さない。bot の知らせは残す。
    const dropped = (left: Letter) => (cause === "user" ? left === opening : retried !== undefined && retried.resent.has(left.id) && (left.text === RETRY_TEXT || !left.text.startsWith(NOTICE_HEAD)));
    this.#carried = unread.filter((left) => status !== "aborted" || !dropped(left));
    if (this.#carried.some((left) => owned.has(left.id))) this.#noticesWanted = true;
    this.#opening = [];
    // 失敗をくり返さないよう、知らせで始まった返事が失敗したら、持ち主が次に送るまで始めない。
    if (status === "usage_limit" || (cause !== "user" && status !== "done" && status !== "aborted" && ledger.waiting.size === 0)) this.#held = true;
    const pending = this.#carried.length > 0 || ledger.waiting.size > 0 || ledger.unreported.size > 0 || ledger.unreportedCommands.size > 0;
    const carried = this.#carried.map(({ text, ...rest }) => ({ text, ...attachedOf(rest) }));
    this.journal.append({
      kind: "run_finished",
      status,
      detail,
      limit,
      turns,
      usage,
      durationMs,
      ...(this.#held && pending ? { held: true } : {}),
      ...(carried.length > 0 ? { carried } : {}),
      ...(status === "error" ? { retry: this.#retrySource(draft, sessionId !== undefined && letters.some((given) => !unread.includes(given)), provider) } : {}),
    });
    this.save();
    this.ports.save({ lastStatus: status });
  }

  // やり直した返事が何も読まずに終わったら、依頼を読んだ会話は、前の返事の物のまま。
  #retrySource({ byOwner, retried }: Draft, read: boolean, provider: string | undefined): RetrySource {
    const from = read ? provider : retried?.source.provider;
    return { byOwner, read: read || retried?.source.read === true, ...(from === undefined ? {} : { provider: from }) };
  }
}
