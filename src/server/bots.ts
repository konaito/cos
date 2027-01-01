import { ENTRANCE_AGENT } from "../shared/protocol.ts";
import type { Policy } from "./access.ts";
import type { BotLives } from "./botlives.ts";
import { interruptedReport, listingText, oneLine, STATUS_WORD, stillRunningText } from "./crewtext.ts";
import { delegationViolation } from "./delegation.ts";
import type { Lead, NewJob, Reply } from "./desk.ts";
import type { Journal } from "./journal.ts";
import { letter } from "./mail.ts";
import type { BotRecord, Member, Members } from "./members.ts";
import type { Replies } from "./replies.ts";

// bot を立てる、様子を見る、追加で頼む、止める。CoS とマネージャーの道具と、画面と、サーバーの立て直しから呼ばれる。
export class Bots {
  constructor(
    private readonly journal: Journal,
    private readonly members: Members,
    private readonly lives: BotLives,
    private readonly front: Pick<Replies, "spendStart" | "botInterrupted" | "ownerOnly">,
    private readonly currentPolicy: () => Policy,
  ) {}

  // 前のサーバーと一緒に止まった bot を、止まったと分かる形で閉じる。続きは tell_bot で頼める。
  // まだ始まっていなかった bot は閉じずに、始め直す。
  closeInterrupted(): void {
    const { openJobs, ranMs } = this.journal.ledger;
    let changed = false;
    for (const { record, life } of this.members.all) {
      // job_finished を書いた後、控えを保存する前に落ちた bot。記録で終わっていない bot は、下で扱う。
      if (!life && record.status === "running" && !openJobs.has(record.id)) {
        record.status = "aborted";
        changed = true;
      }
    }
    // 更新のために止めた分は、続きから動かす。
    for (const { record, life } of this.members.all) if (!life && record.paused) this.members.unstarted.add(record.id);
    for (const [jobId, { botId }] of [...openJobs].filter(([jobId]) => !this.members.isRunning(jobId))) {
      changed = true;
      const member = this.members.get(jobId);
      if (member && member.record.sessionId === undefined && member.record.threads === undefined && !member.record.stopped && member.inbox.length > 0) {
        this.members.unstarted.add(jobId);
        continue;
      }
      if (member) member.record.status = "aborted";
      this.journal.append({ kind: "job_finished", jobId, botId, status: "aborted", reply: interruptedReport(member), durationMs: ranMs.get(jobId) });
      if (member && member.record.parentId === undefined) this.front.botInterrupted();
    }
    if (changed) this.members.save();
  }

  startUnstarted(): void {
    const { unstarted } = this.members;
    // 立てた側を先に動かす。下の bot は、立てた側の担当を一緒に使う。
    const waiting = this.members.all.filter(({ record }) => unstarted.has(record.id));
    unstarted.clear();
    for (const member of waiting) this.lives.bringUp(member);
  }

  stopAll(): boolean {
    const unstarted = [...this.members.unstarted];
    for (const jobId of unstarted) this.stop(jobId);
    // 始まり直した bot は、立てた側が止まっていることがあるので、それも止める。
    const tops = this.members.live.filter((member) => this.members.parentOf(member)?.life === undefined);
    for (const member of tops) void this.lives.stop(member, true);
    return tops.length > 0 || unstarted.length > 0;
  }

  stop(jobId: string): boolean {
    const member = this.members.get(jobId);
    if (member?.record.paused && this.members.unstarted.delete(jobId)) {
      for (const child of this.members.children(jobId)) this.stop(child.record.id);
      this.lives.stopPaused(member, member.record.parentId === undefined);
      return true;
    }
    if (member && this.members.unstarted.delete(jobId)) {
      member.record.status = "aborted";
      member.record.stopped = true;
      member.inbox = [];
      this.journal.append({ kind: "job_finished", jobId, botId: member.record.bot, status: "aborted", reply: "始まる前に停止されました" });
      this.members.save();
      return true;
    }
    if (!member?.life) return false;
    void this.lives.stop(member, member.record.parentId === undefined);
    return true;
  }

  // parentId は CoS なら undefined。見えるのも触れるのも、自分が立てた bot だけになる。
  leadOf(parentId: string | undefined, policy: () => Policy): Lead {
    const own = (id: string) => {
      const member = this.members.get(id);
      return member && member.record.parentId === parentId ? member : undefined;
    };
    const unknown = (id: string): Reply => ({ ok: false, text: `${id} は、あなたが起動した bot ではありません。list_bots で ID を確認してください` });
    return {
      start: (job) => this.#start(parentId, job, policy()),
      list: () => listingText(this.members, parentId, this.journal.now()),
      tell: (id, text) => {
        const member = own(id);
        return member ? this.#tell(member, text) : unknown(id);
      },
      stop: async (id) => {
        const member = own(id);
        if (!member) return unknown(id);
        if (!member.life) return { ok: true, text: `${id} はもう実行中ではありません（${STATUS_WORD[member.record.status]}）` };
        await this.lives.stop(member, true);
        if (parentId === undefined && this.journal.ledger.unreported.has(id)) this.journal.append({ kind: "notices", jobIds: [id], during: true });
        return { ok: true, text: `${member.record.bot}「${member.record.title}」を停止しました。続きは tell_bot で依頼できます。${stillRunningText(this.members, parentId)}` };
      },
    };
  }

  #start(parentId: string | undefined, { bot, title, prompt }: NewJob, leadPolicy: Policy): Reply {
    const lead = parentId === undefined ? undefined : this.members.get(parentId);
    if (lead && !lead.life) return { ok: false, text: "起動しませんでした。依頼した側がすでに終了しています" };
    if (!leadPolicy.agents.some((agent) => agent.name === bot)) leadPolicy.admit(this.currentPolicy());
    const reason = delegationViolation({ agentType: lead ? lead.record.bot : ENTRANCE_AGENT }, bot, leadPolicy);
    if (reason) return { ok: false, text: `CoS の決まりで止めました: ${reason}` };
    if (prompt.trim() === "") return { ok: false, text: "起動しませんでした。prompt が空です" };
    const refused = parentId === undefined ? (this.front.ownerOnly(bot) ?? this.front.spendStart()) : undefined;
    if (refused) return refused;
    const id = `b-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
    const record: BotRecord = { id, bot, title: oneLine(title, 80) || bot, parentId, startedAt: new Date().toISOString(), status: "running", made: [] };
    const member = this.members.add(record, [letter(prompt)]);
    this.journal.append({ kind: "job_started", jobId: id, botId: bot, description: record.title, prompt, detached: true, estimate: this.journal.estimate(bot, false), ...(parentId ? { parentJobId: parentId } : {}) });
    const failed = this.lives.bringUp(member);
    if (failed !== undefined) return { ok: false, text: `${bot}「${record.title}」 id=${id} は動いていません。${failed}` };
    return { ok: true, text: `起動しました: ${bot}「${record.title}」 id=${id}。バックグラウンドで実行中です。終わると知らせが届くので、待たずに返事を終えてかまいません。結果はまだ無いので、推測で書かないでください` };
  }

  #tell(member: Member, text: string): Reply {
    if (text.trim() === "") return { ok: false, text: "送信しませんでした。メッセージが空です" };
    const { record } = member;
    if (!member.life && record.sessionId === undefined && record.threads === undefined && member.inbox.length === 0) return { ok: false, text: `${record.id} は動き出す前に停止したので、続きがありません。start_bot で起動し直してください` };
    const waiting = this.members.unstarted.has(record.id);
    const blocked = record.parentId === undefined ? this.front.ownerOnly(record.bot) : undefined;
    if (blocked) return blocked;
    const refused = !member.life && !waiting && record.parentId === undefined ? this.front.spendStart() : undefined;
    if (refused) return refused;
    this.journal.append({ kind: "job_message", jobId: record.id, text });
    member.inbox.push(letter(text));
    this.members.save();
    if (member.life || waiting) {
      member.life?.wake();
      return { ok: true, text: `${record.id} に送信しました。次の区切りで届きます` };
    }
    const failed = this.lives.resume(member);
    if (failed !== undefined) return { ok: false, text: `${record.id} は続きから再開できませんでした。${failed}` };
    return { ok: true, text: `${record.id} は${STATUS_WORD[record.status]}後だったので、続きから再開しました。終わると知らせが届きます` };
  }
}
