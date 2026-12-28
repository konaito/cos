import type { JobSummary, LogEvent, RunningJob, RunUsage } from "../shared/protocol.ts";

// 画面に出すためだけの計算。見張りと同じプロセスで動くので、持ち主がマージする（authority.ts の mergeableInOwnRepo）。
// 次の物は置かない。持ち主の文、モデルに届く文、許可と上限の判断に使う値、ファイルとプロセスと通信。
// 値の import を足さず、受け取った物だけから返す。test/boundary.test.ts が確かめる。

const TOOL_OUTPUT_LIMIT = 8000;
const TITLE_LIMIT = 40;

export function clip(text: string): string {
  return text.length > TOOL_OUTPUT_LIMIT
    ? `${text.slice(0, TOOL_OUTPUT_LIMIT)}\n…（${text.length - TOOL_OUTPUT_LIMIT}字を省いた）`
    : text;
}

export type ModelUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  costUSD?: number;
};

export function usageOf(models: Record<string, ModelUsage> | undefined): RunUsage | undefined {
  const entries = Object.values(models ?? {});
  if (entries.length === 0) return undefined;
  const sum = (pick: (model: ModelUsage) => number | undefined) => entries.reduce((total, model) => total + (pick(model) ?? 0), 0);
  return {
    costUsd: sum((model) => model.costUSD),
    inputTokens: sum((model) => model.inputTokens),
    outputTokens: sum((model) => model.outputTokens),
    cacheReadTokens: sum((model) => model.cacheReadInputTokens),
    cacheWriteTokens: sum((model) => model.cacheCreationInputTokens),
  };
}

export const titleOf = (text: string): string => text.replace(/\s+/g, " ").slice(0, TITLE_LIMIT) || "画像";

// 1つの会話のログから、bot の仕事の一覧を組み立てる。
export function jobsOf(conversationId: string, events: LogEvent[], unfinished: (jobId: string) => "running" | "aborted"): JobSummary[] {
  const jobs = new Map<string, JobSummary>();
  for (const event of events) {
    if (event.kind === "job_started") {
      jobs.set(event.jobId, {
        jobId: event.jobId,
        botId: event.botId,
        conversationId,
        description: event.description,
        prompt: event.prompt,
        status: unfinished(event.jobId),
        reply: "",
        startedAt: event.at,
      });
    } else if (event.kind === "job_finished" || event.kind === "job_resumed") {
      const job = jobs.get(event.jobId);
      if (!job) continue;
      if (event.kind === "job_finished") Object.assign(job, { status: event.status, reply: event.reply, endedAt: event.at });
      else Object.assign(job, { status: unfinished(event.jobId), reply: "", endedAt: undefined });
    }
  }
  return [...jobs.values()];
}

export const newestFirst = (jobs: JobSummary[]): JobSummary[] => [...jobs].sort((a, b) => b.startedAt.localeCompare(a.startedAt));

// jobs は新しい順。
export function jobStatsOf(jobs: JobSummary[]): { jobCount: number; lastJobAt?: string; runningJobs: RunningJob[] } {
  return {
    jobCount: jobs.length,
    lastJobAt: jobs[0]?.startedAt,
    runningJobs: jobs
      .filter((job) => job.status === "running")
      .map(({ jobId, conversationId, description, startedAt }) => ({ jobId, conversationId, description, startedAt })),
  };
}
