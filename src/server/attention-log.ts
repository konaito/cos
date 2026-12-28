import type { LogEvent, RunStatus } from "../shared/protocol.ts";

// 会話の控えから読める、次の手が要るかもしれない物。控えだけで決まるので、サーバーを立て直しても同じになる。

export type Mark = { at: string; text: string; jobId?: string };
export type Found = { at: string; value: string };
export type FromLog = { failed: Mark[]; review?: Mark; prs: Found[]; worktrees: Found[] };

export type LogContext = {
  // CoS の返事か bot が動いている。
  running: boolean;
  isRunning: (jobId: string) => boolean;
  // 持ち主の GitHub のアカウント。この人のリポジトリの PR は、返事と報告に書かれた URL も拾う。
  owner?: string;
};

const FAILURE: Record<Exclude<RunStatus, "done">, string> = {
  error: "エラーで止まった",
  usage_limit: "利用上限で止まった",
  timeout: "時間の上限で止まった",
  max_turns: "ターン数の上限で止まった",
  aborted: "中断した",
};

const PR_URL = /https:\/\/github\.com\/([\w.-]+)\/[\w.-]+\/pull\/\d+/g;
const PR_CREATE = /\bgh\s+pr\s+create\b/;
const WORKTREE_ADD = /\bgit\b[^\n;&|]*\bworktree\s+add\b([^\n;&|]*)/g;
const WORKTREE_PATH = /[^\s"'=]+\.wt\/[^\s"']+/;

export function readLog(events: readonly LogEvent[], { running, isRunning, owner }: LogContext): FromLog {
  const jobs = new Map<string, { label: string; top: boolean; at: string; failed?: Mark; done?: boolean }>();
  const commands = new Map<string, string>();
  const prs = new Map<string, string>();
  const worktrees = new Map<string, string>();
  const canceled = new Set(events.flatMap((event) => (event.kind === "user_canceled" ? [event.messageId] : [])));
  let runFailure: Mark | undefined;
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
      // messageId の無い文は、端末で打った分。
      case "user":
        if (!event.messageId) finished = undefined;
        break;
      case "text":
        mentioned(event.text, at);
        break;
      case "tool_call": {
        const command = (event.input as { command?: unknown } | null)?.command;
        if (typeof command === "string") commands.set(event.id, command);
        break;
      }
      case "tool_result": {
        const command = commands.get(event.id);
        if (command === undefined || event.isError) break;
        if (PR_CREATE.test(command)) for (const [url] of event.output.matchAll(PR_URL)) prs.set(url, at);
        for (const [, args] of command.matchAll(WORKTREE_ADD)) {
          const path = WORKTREE_PATH.exec(args!)?.[0];
          if (path) worktrees.set(path, at);
        }
        break;
      }
      case "job_started":
        jobs.set(event.jobId, { label: `${event.botId}「${event.description}」`, top: event.parentJobId === undefined, at });
        break;
      case "job_resumed": {
        const job = jobs.get(event.jobId);
        if (job) Object.assign(job, { failed: undefined, done: false, at });
        break;
      }
      case "job_finished": {
        mentioned(event.reply, at);
        const job = jobs.get(event.jobId);
        if (!job) break;
        job.done = true;
        job.failed = undefined;
        // bot の下の bot は、上の bot が受け取って片付ける。
        if (!job.top) break;
        if (event.status === "done") finished = { at, text: `${job.label}が終わった`, jobId: event.jobId };
        else job.failed = { at, text: `${job.label}が${FAILURE[event.status]}`, jobId: event.jobId };
        break;
      }
      case "run_finished":
        if (event.status === "done") {
          runFailure = undefined;
          finished = { at, text: "返事が終わった" };
        } else if (event.status !== "aborted" || event.interrupted) {
          runFailure = { at, text: `CoS の返事が${FAILURE[event.status]}` };
        }
        // それ以外の aborted は、持ち主が自分で止めた返事。
        break;
      default:
        break;
    }
  }

  const failed = [...jobs].flatMap(([jobId, job]) => {
    if (job.failed) return [job.failed];
    return job.top && !job.done && !isRunning(jobId) ? [{ at: job.at, text: `${job.label}が終わりを残さずに止まった`, jobId }] : [];
  });
  if (runFailure) failed.push(runFailure);
  return {
    failed: failed.sort((a, b) => a.at.localeCompare(b.at)),
    review: running ? undefined : finished,
    prs: [...prs].map(([value, at]) => ({ value, at })),
    worktrees: [...worktrees].map(([value, at]) => ({ value, at })),
  };
}
