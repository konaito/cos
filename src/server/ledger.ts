import { attachedOf, type CommandStatus, type LogEvent, type PersistedBody, type RunStatus, type Said } from "../shared/protocol.ts";
import { TERMINAL } from "./replay.ts";

export type FinishedJob = { jobId: string; botId: string; title: string; status: RunStatus; reply: string; durationMs?: number };

export type FinishedCommand = { commandId: string; code: string; status: CommandStatus; exitCode?: number; durationMs: number; output: string };

// CoS に渡す出力の上限（字）。最後の部分を残す。
export const COMMAND_OUTPUT_FOR_COS = 6_000;

// 会話のログから読める、まだ片付いていない物。サーバーを立て直しても、ログを読み直せば同じになる。
export class Ledger {
  // 送られたが、CoS に渡していない文。送った順に並ぶ。
  readonly waiting = new Map<string, Said>();
  readonly seen = new Set<string>();
  // 終わったが、CoS に知らせていない bot。
  readonly unreported = new Map<string, FinishedJob>();
  // 動いているコマンドと、終わったが CoS に知らせていないコマンド。
  readonly openCommands = new Map<string, { code: string; output: string }>();
  readonly unreportedCommands = new Map<string, FinishedCommand>();
  #reportedCommands: FinishedCommand[] = [];
  // 途中で終わった返事に、途中で足した文。サーバーが、すぐ次の返事で渡し直す。
  again: Said[] = [];
  // 読まれずに残っていて、自分からは渡さない文。次の返事が始まると空になる。
  left: Said[] = [];
  // いまの返事が、前から引き継いで受け取った文。
  #inherited: Said[] = [];
  #opening?: Said;
  #during: Said[] = [];
  #reported: FinishedJob[] = [];
  // ターミナルで続けた1通を読んでいる。サーバーが渡した文は、その中で読まれない。
  #outside = false;
  // CoS の返事が始まったまま、終わりが書かれていない。
  replyOpen = false;
  readonly openJobs = new Map<string, { botId: string; title: string; top: boolean }>();
  readonly #jobs = new Map<string, { botId: string; title: string; top: boolean }>();

  // 読み込んだログで、まだ終わっていない bot が動いていた時間。止まっていた間と、寝ていた間は含めない。
  readonly ranMs = new Map<string, number>();

  constructor(events: Iterable<LogEvent>) {
    const begun = new Map<string, number>();
    const slept = new Map<string, number>();
    let last = 0;
    for (const event of events) {
      this.apply(event);
      last = Date.parse(event.at);
      if (event.kind === "job_started" || event.kind === "job_resumed") {
        begun.set(event.jobId, last);
        slept.delete(event.jobId);
      } else if (event.kind === "job_slept") slept.set(event.jobId, (slept.get(event.jobId) ?? 0) + event.ms);
    }
    for (const jobId of this.openJobs.keys()) this.ranMs.set(jobId, Math.max(1, last - (begun.get(jobId) ?? last) - (slept.get(jobId) ?? 0)));
  }

  // いまの返事が途中で終わったときに、残したまま次の1通を待つ文。引き継いだ文が無ければ空。
  // 引き継いだ古い文だけが自分から動くと、後の取り消しが落ちる。始まりの文は同じ1通にまとめて渡したので、一緒に残す。
  get holding(): Said[] {
    if (this.#inherited.length === 0) return [];
    return [...this.#inherited, ...(this.#opening ? [this.#opening] : []), ...this.#during];
  }

  apply(event: PersistedBody): void {
    switch (event.kind) {
      case "user_queued":
        this.seen.add(event.messageId);
        this.waiting.set(event.messageId, { text: event.text, ...attachedOf(event) });
        break;
      case "user_canceled":
        this.waiting.delete(event.messageId);
        break;
      case "user":
        if (event.messageId) this.waiting.delete(event.messageId);
        if (event.during) this.#during.push({ text: event.text, ...attachedOf(event) });
        else {
          this.#open();
          this.#opening = { text: event.text, ...attachedOf(event) };
        }
        break;
      case "run_started":
        if (event.profile !== TERMINAL) break;
        this.#outside = true;
        // 打った文から始まった分は、さっき引き継いだ扱いにした文を戻す。
        if (this.replyOpen) this.left = this.#inherited;
        break;
      case "job_started": {
        if (!event.detached) break;
        const job = { botId: event.botId, title: event.description, top: event.parentJobId === undefined };
        this.#jobs.set(event.jobId, job);
        this.openJobs.set(event.jobId, job);
        break;
      }
      case "job_resumed": {
        const job = this.#jobs.get(event.jobId);
        if (job) this.openJobs.set(event.jobId, job);
        this.unreported.delete(event.jobId);
        break;
      }
      case "job_finished": {
        const job = this.#jobs.get(event.jobId);
        if (!job) break;
        this.openJobs.delete(event.jobId);
        const { jobId, botId, status, reply, durationMs } = event;
        if (job.top) this.unreported.set(jobId, { jobId, botId, title: job.title, status, reply, durationMs });
        break;
      }
      case "notices":
        if (!event.during) this.#open();
        for (const jobId of event.jobIds) {
          const job = this.unreported.get(jobId);
          if (job) this.#reported.push(job);
          this.unreported.delete(jobId);
        }
        for (const commandId of event.commandIds ?? []) {
          const command = this.unreportedCommands.get(commandId);
          if (command) this.#reportedCommands.push(command);
          this.unreportedCommands.delete(commandId);
        }
        break;
      case "command_started":
        this.openCommands.set(event.commandId, { code: event.code, output: "" });
        break;
      case "command_output": {
        const command = this.openCommands.get(event.commandId);
        if (command) command.output = (command.output + event.chunk).slice(-COMMAND_OUTPUT_FOR_COS);
        break;
      }
      case "command_finished": {
        const command = this.openCommands.get(event.commandId);
        if (!command) break;
        this.openCommands.delete(event.commandId);
        const { commandId, status, exitCode, durationMs, tail } = event;
        const output = (command.output + (tail ?? "")).slice(-COMMAND_OUTPUT_FOR_COS);
        this.unreportedCommands.set(commandId, { commandId, code: command.code, status, exitCode, durationMs, output });
        break;
      }
      case "run_finished":
        this.replyOpen = false;
        if (this.#outside) {
          this.#outside = false;
          break;
        }
        if (!event.interrupted) {
          this.left = event.carried ?? [];
          break;
        }
        this.left = event.carried ?? this.holding;
        this.again = this.left.length > 0 ? [] : this.#during;
        for (const command of this.#reportedCommands) this.unreportedCommands.set(command.commandId, command);
        for (const job of this.#reported) if (!this.openJobs.has(job.jobId)) this.unreported.set(job.jobId, job);
        break;
      default:
        break;
    }
  }

  #open(): void {
    this.replyOpen = true;
    this.#inherited = [...this.left, ...this.again];
    this.left = [];
    this.again = [];
    this.#opening = undefined;
    this.#during = [];
    this.#reported = [];
    this.#reportedCommands = [];
  }
}
