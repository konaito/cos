import type { Estimate, JobSummary, LogEvent, RunningJob, RunUsage } from "../shared/protocol.ts";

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

// これより少ないと p90 が最大値と変わらず、1件で大きく動くので、数字を出さない。
export const MIN_SAMPLES = 5;

export type Sample = { botId: string; followUp: boolean; ms: number };
type Segment = { botId: string; followUp: boolean; ms?: number; done: boolean; told: boolean };

// 1つの会話のログから、bot の実行にかかった時間を拾う。最初の実行と、tell_bot で続きを頼んだ実行は分ける。
// 数えるのは、終わった（done）実行だけ。失敗、停止、時間切れは、仕事が終わるまでの時間ではない。
export function samplesOf(events: LogEvent[]): Sample[] {
  const samples: Sample[] = [];
  const segments = new Map<string, Segment>();
  const take = ({ botId, followUp, ms, done }: Segment) => {
    if (done && ms !== undefined) samples.push({ botId, followUp, ms });
  };
  for (const event of events) {
    if (event.kind === "job_started") {
      // detached でないのは、返事と一緒に終わる古い形の記録。
      if (event.detached) segments.set(event.jobId, { botId: event.botId, followUp: false, ms: 0, done: false, told: false });
      continue;
    }
    if (event.kind !== "job_message" && event.kind !== "job_resumed" && event.kind !== "job_finished") continue;
    const segment = segments.get(event.jobId);
    if (!segment) continue;
    if (event.kind === "job_message") segment.told = true;
    else if (event.kind === "job_finished") {
      // 0 や欠けた値、記録から作り直した値は実測ではない。
      const measured = !event.rebuilt && event.durationMs !== undefined && event.durationMs > 0;
      segment.ms = measured && segment.ms !== undefined ? segment.ms + event.durationMs! : undefined;
      segment.done = event.status === "done";
      segment.told = false;
    } else if (segment.told) {
      take(segment);
      Object.assign(segment, { followUp: true, ms: 0, done: false });
    } else {
      // 追加の指示が無いのに続くのは、終わり際に届いた文を読むためで、同じ実行の続き。
      segment.done = false;
    }
  }
  for (const segment of segments.values()) take(segment);
  return samples;
}

// 推測は中央値、p90 は小さい順で9割目の値。
export function estimateOf(durations: number[]): Estimate {
  const count = durations.length;
  if (count < MIN_SAMPLES) return { count };
  const sorted = [...durations].sort((a, b) => a - b);
  const medianMs = Math.round((sorted[Math.floor((count - 1) / 2)]! + sorted[Math.floor(count / 2)]!) / 2);
  return { count, medianMs, p90Ms: sorted[Math.ceil((count * 9) / 10) - 1]! };
}
