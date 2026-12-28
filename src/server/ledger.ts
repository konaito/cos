import type { LogEvent, PersistedBody, RunStatus } from "../shared/protocol.ts";

export type Said = { text: string; images?: string[] };
export type FinishedJob = { jobId: string; botId: string; title: string; status: RunStatus; reply: string; durationMs?: number };

// 会話のログから読める、まだ片付いていない物。サーバーを立て直しても、ログを読み直せば同じになる。
export class Ledger {
  // 送られたが、CoS に渡していない文。送った順に並ぶ。
  readonly waiting = new Map<string, Said>();
  readonly seen = new Set<string>();
  // 終わったが、CoS に知らせていない bot。
  readonly unreported = new Map<string, FinishedJob>();
  // 途中で終わった返事が受け取っていた知らせと、途中で足した文。次の返事で渡し直す。
  again: Said[] = [];
  // 終わった返事が読まずに残した文。次の返事が始まると空になる。
  left: Said[] = [];
  #inherited: Said[] = [];
  #during: Said[] = [];
  #reported: FinishedJob[] = [];
  // CoS の返事が始まったまま、終わりが書かれていない。
  replyOpen = false;
  readonly openJobs = new Map<string, { botId: string; title: string; top: boolean }>();
  readonly #jobs = new Map<string, { botId: string; title: string; top: boolean }>();

  // 読み込んだログで、まだ終わっていない bot が動いていた時間。止まっていた間は含めない。
  readonly ranMs = new Map<string, number>();

  constructor(events: Iterable<LogEvent>) {
    const begun = new Map<string, number>();
    let last = 0;
    for (const event of events) {
      this.apply(event);
      last = Date.parse(event.at);
      if (event.kind === "job_started" || event.kind === "job_resumed") begun.set(event.jobId, last);
    }
    for (const jobId of this.openJobs.keys()) this.ranMs.set(jobId, Math.max(1, last - (begun.get(jobId) ?? last)));
  }

  apply(event: PersistedBody): void {
    switch (event.kind) {
      case "user_queued":
        this.seen.add(event.messageId);
        this.waiting.set(event.messageId, { text: event.text, images: event.images });
        break;
      case "user_canceled":
        this.waiting.delete(event.messageId);
        break;
      case "user":
        if (event.messageId) this.waiting.delete(event.messageId);
        if (event.during) this.#during.push({ text: event.text, images: event.images });
        else this.#open();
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
        break;
      case "run_finished":
        this.replyOpen = false;
        if (!event.interrupted) {
          this.left = event.carried ?? [];
          break;
        }
        this.again = [...this.#inherited, ...this.#during];
        for (const job of this.#reported) if (!this.openJobs.has(job.jobId)) this.unreported.set(job.jobId, job);
        break;
      default:
        break;
    }
  }

  #open(): void {
    this.replyOpen = true;
    this.#inherited = this.left;
    this.left = [];
    this.again = [];
    this.#during = [];
    this.#reported = [];
  }
}
