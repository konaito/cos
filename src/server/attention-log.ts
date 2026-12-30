import type { LogEvent, Notice, RunStatus } from "../shared/protocol.ts";
import { withReason } from "../shared/reason.ts";

// 会話の控えから読める、次の手が要るかもしれない物。控えだけで決まるので、サーバーを立て直しても同じになる。

export type Mark = { at: string; text: string; jobId?: string };
export type Found = { at: string; value: string };
// worktree を作るコマンド1回。場所が文字列から分からないことがあるので、動いていた時間（from から to）も持つ。
export type Add = { from: string; to: string; working: boolean; targets: { path: string; branch?: string }[] };
export type FromLog = { failed: Mark[]; review?: Mark; prs: Found[]; adds: Add[] };

export type LogContext = {
  isRunning: (jobId: string) => boolean;
  // 持ち主の GitHub のアカウント。この人のリポジトリの PR は、返事と報告に書かれた URL も拾う。
  owner?: string;
  // 控えのうち、ディスクに書けていない最初の番号。全部書けていれば無い。
  unwrittenFrom?: number;
  // 会話の JSON を最後に書けた時刻。
  savedAt?: string;
};

const FAILURE: Record<Exclude<RunStatus, "done">, string> = {
  error: "エラーで停止しました",
  usage_limit: "利用上限で停止しました",
  timeout: "時間切れで停止しました",
  max_turns: "ターン数の上限で停止しました",
  aborted: "中断しました",
};

const PR_URL = /https:\/\/github\.com\/([\w.-]+)\/[\w.-]+\/pull\/\d+/g;
const PR_CREATE = /\bgh\s+pr\s+create\b/;
const WORKTREE_ADD = /\bgit\b[^\n;&|]*\bworktree\s+add\b([^\n;&|]*)/g;
const WORKTREE_PATH = /[^\s"'=]+\.wt\/[^\s"']+/;
// 返事の無いコマンドは、Bash の時間の上限（最長10分）までに終わったことにする。
const UNANSWERED_MS = 10 * 60_000;

// git worktree add の引数から、作る先とブランチを読む。
function targetOf(args: string): { path: string; branch?: string } | undefined {
  const path = WORKTREE_PATH.exec(args)?.[0];
  if (!path) return undefined;
  const branch = /(?:^|\s)-[bB]\s+["']?([^\s"'$]+)/.exec(args)?.[1] ?? /\.wt\/[^\s"']+["']?\s+["']?([^\s"'$<>-][^\s"'$<>]*)/.exec(args)?.[1];
  return { path, ...(branch ? { branch } : {}) };
}

type Job = { label: string; top: boolean; at: string; failed?: Mark; done: boolean; endedOnce: boolean };
type BashCall = { command: string; at: string; jobId?: string; answered?: string };

export const startedJobs = (events: readonly LogEvent[]): string[] => [...new Set(events.flatMap((event) => (event.kind === "job_started" || event.kind === "job_resumed" ? [event.jobId] : [])))];

function jobFailures(jobs: ReadonlyMap<string, Job>, isRunning: LogContext["isRunning"]): Mark[] {
  return [...jobs].flatMap(([jobId, job]) => {
    if (job.top && !job.done && !isRunning(jobId)) return [{ at: job.at, text: `${job.label}が報告を残さずに停止しました`, jobId }];
    return job.failed ? [job.failed] : [];
  });
}

function runFailure(status: keyof typeof FAILURE, detail: string | undefined, at: string): Mark {
  const reason = detail?.trim().split("\n")[0]?.trim() ?? "";
  return { at, text: withReason(`CoS の返事が${FAILURE[status]}`, reason, 160) };
}

// 控えの知らせがディスクから読めるのは、その後に書けたから。書けていない間の知らせだけが残っている。
function unresolved(notice: Notice, seq: number, { unwrittenFrom, savedAt }: LogContext): boolean {
  switch (notice.of) {
    case "log":
      return unwrittenFrom !== undefined && seq >= unwrittenFrom;
    case "record":
      return savedAt === undefined || savedAt <= notice.failedAt;
    case "other":
      return true;
  }
}

function addOf({ command, at, jobId, answered }: BashCall, jobs: ReadonlyMap<string, Job>, isRunning: LogContext["isRunning"]): Add | undefined {
  if (!/\bworktree\s+add\b/.test(command)) return undefined;
  const job = jobId === undefined ? undefined : jobs.get(jobId);
  const targets = [...command.matchAll(WORKTREE_ADD)].flatMap(([, args]) => targetOf(args!) ?? []);
  // 作った bot が動いていて、まだ一度も終わっていない間だけ、作業の途中とみなす。
  const working = job !== undefined && !job.endedOnce && isRunning(jobId!);
  return { from: at, to: answered ?? new Date(Date.parse(at) + UNANSWERED_MS).toISOString(), working, targets };
}

export function readLog(events: readonly LogEvent[], context: LogContext): FromLog {
  const { isRunning, owner } = context;
  const jobs = new Map<string, Job>();
  const commands = new Map<string, BashCall>();
  const prs = new Map<string, string>();
  const canceled = new Set(events.flatMap((event) => (event.kind === "user_canceled" ? [event.messageId] : [])));
  const runFailures: Mark[] = [];
  const notices: Mark[] = [];
  let lastSuccess = "";
  let finished: Mark | undefined;

  const mentioned = (text: string, at: string) => {
    if (!owner) return;
    for (const [url, account] of text.matchAll(PR_URL)) if (account!.toLowerCase() === owner.toLowerCase()) prs.set(url, at);
  };

  for (const event of events) {
    const { at } = event;
    switch (event.kind) {
      // 持ち主が次の文を送ったら、それより前の完了は確認済み。
      case "user_queued":
        if (!canceled.has(event.messageId)) finished = undefined;
        break;
      // messageId の無い文は、ターミナルで打った分。
      case "user":
        if (!event.messageId) finished = undefined;
        break;
      case "text":
        mentioned(event.text, at);
        break;
      case "tool_call": {
        const command = (event.input as { command?: unknown } | null)?.command;
        if (typeof command === "string") commands.set(event.id, { command, at, jobId: event.jobId });
        break;
      }
      // 後の段で失敗しても、前の段の worktree と PR は出来ていることがあるので、失敗した結果も読む。
      case "tool_result": {
        const call = commands.get(event.id);
        if (!call) break;
        call.answered = at;
        if (PR_CREATE.test(call.command)) for (const [url] of event.output.matchAll(PR_URL)) prs.set(url, at);
        break;
      }
      case "job_started":
        jobs.set(event.jobId, { label: `${event.botId}「${event.description}」`, top: event.parentJobId === undefined, at, done: false, endedOnce: false });
        break;
      case "job_resumed": {
        const job = jobs.get(event.jobId);
        if (job) Object.assign(job, { done: false, failed: undefined, at });
        break;
      }
      case "job_finished": {
        mentioned(event.reply, at);
        const job = jobs.get(event.jobId);
        if (!job) break;
        job.done = true;
        job.endedOnce = true;
        job.failed = undefined;
        // bot の下の bot は、上の bot が受け取って片付ける。
        if (!job.top) break;
        if (event.status === "done") finished = { at, text: `${job.label}が終わりました`, jobId: event.jobId };
        else job.failed = { at, text: `${job.label}が${FAILURE[event.status]}`, jobId: event.jobId };
        break;
      }
      case "run_finished":
        if (event.notice) {
          if (unresolved(event.notice, event.seq, context)) notices.push({ at, text: event.detail?.split("\n")[0]?.slice(0, 160) ?? "サーバーの知らせ" });
        } else if (event.status === "done") {
          finished = { at, text: "返事が終わりました" };
          // ターミナルで続けた分は、古い時刻のまま後から届く。
          if (at > lastSuccess) lastSuccess = at;
        }
        // それ以外の aborted は、持ち主が自分で止めた返事。
        else if (event.status !== "aborted" || event.interrupted) runFailures.push(runFailure(event.status, event.detail, at));
        break;
      default:
        break;
    }
  }

  // 印の無い古い知らせは返事の失敗と同じに扱う。返事の直後に足してあるので、成功した返事と同じ時刻になることがある。
  const failures = runFailures.filter((failure) => failure.at >= lastSuccess);

  return {
    failed: [...jobFailures(jobs, isRunning), ...failures, ...notices].sort((a, b) => a.at.localeCompare(b.at)),
    review: finished,
    prs: [...prs].map(([value, at]) => ({ value, at })),
    adds: [...commands.values()].flatMap((call) => addOf(call, jobs, isRunning) ?? []),
  };
}
