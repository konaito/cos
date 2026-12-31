import type { Estimate, JobSummary, LogEvent, RunningJob, RunUsage } from "../shared/protocol.ts";

// 画面に出すためだけの計算。見張りと同じプロセスで動くので、値を何も読み込まない（test/boundary.test.ts）。
// 次の物は置かない。持ち主の文、モデルに届く文、許可と上限の判断に使う値、ファイルとプロセスと通信。
// 値の import を足さず、受け取った物だけから返す。test/boundary.test.ts が確かめる。

const TOOL_OUTPUT_LIMIT = 8000;
const TITLE_LIMIT = 40;

export function clip(text: string): string {
  return text.length > TOOL_OUTPUT_LIMIT
    ? `${text.slice(0, TOOL_OUTPUT_LIMIT)}\n…（${text.length - TOOL_OUTPUT_LIMIT}文字省略）`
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

// 始まりと終わりの epoch ミリ秒。
export type Span = [number, number];

function merged(spans: Span[]): Span[] {
  const result: Span[] = [];
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = result.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else result.push([from, to]);
  }
  return result;
}

const within = (spans: Span[], [from, to]: Span): Span[] => spans.flatMap(([a, b]) => (a < to && b > from ? [[Math.max(a, from), Math.min(b, to)] as Span] : []));
const lengthOf = (spans: Span[]): number => spans.reduce((total, [from, to]) => total + to - from, 0);

export function pastSleepsOf(value: unknown): Span[] | undefined {
  const sleeps = (value as { sleeps?: unknown } | null)?.sleeps;
  const isSpan = (span: unknown): span is Span => Array.isArray(span) && span.length === 2 && span.every((at) => Number.isFinite(at)) && span[0] < span[1];
  return Array.isArray(sleeps) && sleeps.every(isSpan) ? merged(sleeps) : undefined;
}

// job_slept は、起きてから刻み1回分以内に書く。前の版の ms は刻み1回分を引いた値なので、どちらの記録も、刻み1回分を足すと寝た区間を覆う。
const SLEPT_TICK_MS = 5_000;

type Life = { from: number; slept: number; covered: Span[] };

// 番の始まりから終わりまでのうち、所要時間に入っていない時間（更新やサーバーの停止）は、引く分から除く。多めに引かないため。
function unrecordedSleep({ from, slept, covered }: Life, to: number, durationMs: number, sleeps: Span[]): number {
  const asleep = within(sleeps, [from, to]);
  const twice = merged(covered).reduce((total, span) => total + lengthOf(within(asleep, span)), 0);
  const stopped = Math.max(0, to - from - durationMs - slept);
  return Math.max(0, lengthOf(asleep) - twice - stopped);
}

export type Sample = { botId: string; followUp: boolean; ms: number };
type Segment = { botId: string; followUp: boolean; ms?: number; done: boolean; told: boolean; life: Life };

// 1つの会話のログから、bot の実行にかかった時間を拾う。最初の実行と、tell_bot で続きを頼んだ実行は分ける。
// 数えるのは、終わった（done）実行だけ。失敗、停止、時間切れは、仕事が終わるまでの時間ではない。
export function samplesOf(events: LogEvent[], sleeps: Span[] = []): Sample[] {
  const samples: Sample[] = [];
  const segments = new Map<string, Segment>();
  const take = ({ botId, followUp, ms, done }: Segment) => {
    if (done && ms !== undefined) samples.push({ botId, followUp, ms });
  };
  const lifeFrom = (at: string): Life => ({ from: Date.parse(at), slept: 0, covered: [] });
  for (const event of events) {
    if (event.kind === "job_started") {
      // detached でないのは、返事と一緒に終わる古い形の記録。
      if (event.detached) segments.set(event.jobId, { botId: event.botId, followUp: false, ms: 0, done: false, told: false, life: lifeFrom(event.at) });
      continue;
    }
    if (event.kind !== "job_message" && event.kind !== "job_resumed" && event.kind !== "job_finished" && event.kind !== "job_slept") continue;
    const segment = segments.get(event.jobId);
    if (!segment) continue;
    if (event.kind === "job_message") segment.told = true;
    else if (event.kind === "job_slept") {
      const at = Date.parse(event.at);
      segment.life.slept += event.ms;
      segment.life.covered.push([at - event.ms - SLEPT_TICK_MS, at]);
    } else if (event.kind === "job_finished") {
      // 0 や欠けた値、記録から作り直した値は実測ではない。
      const measured = !event.rebuilt && event.durationMs !== undefined && event.durationMs > 0;
      const awake = measured ? Math.max(1, event.durationMs! - unrecordedSleep(segment.life, Date.parse(event.at), event.durationMs!, sleeps)) : 0;
      segment.ms = measured && segment.ms !== undefined ? segment.ms + awake : undefined;
      segment.done = event.status === "done";
      segment.told = false;
    } else {
      if (segment.told) {
        take(segment);
        Object.assign(segment, { followUp: true, ms: 0, done: false });
      } else {
        // 追加の指示が無いのに続くのは、終わり際に届いた文を読むためで、同じ実行の続き。
        segment.done = false;
      }
      segment.life = lifeFrom(event.at);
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
