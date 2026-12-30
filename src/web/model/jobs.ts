import type { Estimate, RunStatus, StreamEvent } from "../../shared/protocol.ts";

export type TextStep = { kind: "text"; seq: number; at: string; text: string };
export type ToolStep = {
  kind: "tool";
  id: string;
  seq: number;
  at: string;
  name: string;
  input: unknown;
  output?: string;
  isError?: boolean;
  abandoned?: true;
  // 入力か出力の長い中身が、まだ届いていない。
  omitted?: true;
};
export type MessageStep = { kind: "message"; seq: number; at: string; text: string };
export type JobStep = { kind: "job"; seq: number; at: string; job: Job };
// 会話の返事の中に置く仕事。
export type JobPart = { kind: "job"; job: Job };
export type Step = TextStep | ToolStep | MessageStep | JobStep;

export type JobStatus = RunStatus | "running";

export type Job = {
  jobId: string;
  botId: string;
  description: string;
  prompt: string;
  status: JobStatus;
  reply: string;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  // startedAt より後で、パソコンがスリープしていた時間。
  sleptMs?: number;
  steps: Step[];
  draft: string;
  detached?: true;
  estimate?: Estimate;
};

export function closeJob(job: Job, status: RunStatus, endedAt?: string): Job {
  if (job.detached) return job;
  const steps = job.steps.map((step) => (step.kind === "job" ? { ...step, job: closeJob(step.job, status, endedAt) } : step));
  return job.status === "running" ? { ...job, steps, status, draft: "", endedAt } : { ...job, steps };
}

export function hasJob(job: Job, jobId: string): boolean {
  return job.jobId === jobId || job.steps.some((step) => step.kind === "job" && hasJob(step.job, jobId));
}

export function updateJob(job: Job, jobId: string, update: (job: Job) => Job): Job {
  if (job.jobId === jobId) return update(job);
  return {
    ...job,
    steps: job.steps.map((step) => (step.kind === "job" && hasJob(step.job, jobId) ? { ...step, job: updateJob(step.job, jobId, update) } : step)),
  };
}

export function childJobs(job: Job): Job[] {
  return job.steps.flatMap((step) => (step.kind === "job" ? [step.job] : []));
}

export function runningFirst<T>(items: readonly T[], statusOf: (item: T) => JobStatus): T[] {
  return [...items.filter((item) => statusOf(item) === "running"), ...items.filter((item) => statusOf(item) !== "running")];
}

// 文や操作は時系列の記録なので動かさず、仕事の行が占める位置の中だけで並べ替える。
export function runningJobStepsFirst(steps: readonly Step[]): Step[] {
  const jobSteps = runningFirst(
    steps.filter((step) => step.kind === "job"),
    (step) => step.job.status,
  );
  let next = 0;
  return steps.map((step) => (step.kind === "job" ? jobSteps[next++]! : step));
}

export type ToolResult = Pick<Extract<StreamEvent, { kind: "tool_result" }>, "output" | "isError" | "omitted">;

export function settleTool<T extends Step | JobPart>(steps: T[], id: string, { output, isError, omitted }: ToolResult): T[] {
  const index = steps.findIndex((step) => step.kind === "tool" && step.id === id);
  if (index < 0) return steps;
  return steps.with(index, { ...steps[index]!, output, isError, ...(omitted ? { omitted } : {}) });
}

export const withoutJobDrafts = (job: Job): Job => ({
  ...job,
  draft: "",
  steps: job.steps.map((step) => (step.kind === "job" ? { ...step, job: withoutJobDrafts(step.job) } : step)),
});

export function elapsedOf(job: Job, now: number): number | undefined {
  const awake = (end: number) => Math.max(0, end - Date.parse(job.startedAt) - (job.sleptMs ?? 0));
  if (job.status === "running") return awake(now);
  if (job.durationMs !== undefined && job.durationMs > 0) return job.durationMs;
  if (job.endedAt) return awake(Date.parse(job.endedAt));
  return undefined;
}
