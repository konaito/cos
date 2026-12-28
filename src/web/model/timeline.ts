import type { LimitInfo, RunStatus, StreamEvent } from "../../shared/protocol.ts";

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
};
export type JobStep = { kind: "job"; seq: number; at: string; job: Job };
export type Step = TextStep | ToolStep | JobStep;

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
  steps: Step[];
  draft: string;
};

function closeJob(job: Job, status: RunStatus, endedAt?: string): Job {
  const steps = job.steps.map((step) => (step.kind === "job" ? { ...step, job: closeJob(step.job, status, endedAt) } : step));
  return job.status === "running" ? { ...job, steps, status, draft: "", endedAt } : { ...job, steps };
}

export type JobPart = { kind: "job"; job: Job };
export type RunPart = TextStep | ToolStep | JobPart;

export type RunItem = {
  kind: "run";
  id: string;
  startedAt: string;
  profile?: string;
  model?: string;
  agents?: string[];
  parts: RunPart[];
  draft: string;
  status: JobStatus;
  detail?: string;
  limit?: LimitInfo;
  turns?: number;
  durationMs?: number;
  endedAt?: string;
  interrupted?: boolean;
};

export type UserItem = { kind: "user"; id: string; seq: number; at: string; text: string };
export type Item = UserItem | RunItem;

export type Timeline = { items: Item[]; lastSeq: number };

export type ConversationStatus = "idle" | JobStatus;

export const EMPTY_TIMELINE: Timeline = { items: [], lastSeq: 0 };

function openRunIndex(items: Item[]): number {
  const last = items.length - 1;
  const item = items[last];
  return item?.kind === "run" && item.status === "running" ? last : -1;
}

function replaceAt<T>(list: T[], index: number, value: T): T[] {
  const copy = list.slice();
  copy[index] = value;
  return copy;
}

function closeRun(run: RunItem, status: RunStatus, extra: Partial<RunItem>): RunItem {
  return {
    ...run,
    ...extra,
    status,
    draft: "",
    parts: run.parts.map((part) =>
      part.kind === "job" ? { kind: "job", job: closeJob(part.job, status, extra.endedAt) } : part,
    ),
  };
}

function withOpenRun(timeline: Timeline, at: string, update: (run: RunItem) => RunItem): Timeline {
  const index = openRunIndex(timeline.items);
  if (index >= 0) {
    return { ...timeline, items: replaceAt(timeline.items, index, update(timeline.items[index] as RunItem)) };
  }
  const run: RunItem = {
    kind: "run",
    id: `run-${timeline.lastSeq + 1}`,
    startedAt: at,
    parts: [],
    draft: "",
    status: "running",
  };
  return { ...timeline, items: [...timeline.items, update(run)] };
}

function hasJob(job: Job, jobId: string): boolean {
  return job.jobId === jobId || job.steps.some((step) => step.kind === "job" && hasJob(step.job, jobId));
}

function updateJob(job: Job, jobId: string, update: (job: Job) => Job): Job {
  if (job.jobId === jobId) return update(job);
  return {
    ...job,
    steps: job.steps.map((step) => (step.kind === "job" && hasJob(step.job, jobId) ? { ...step, job: updateJob(step.job, jobId, update) } : step)),
  };
}

function withJob(timeline: Timeline, jobId: string, update: (job: Job) => Job): Timeline {
  for (let i = timeline.items.length - 1; i >= 0; i--) {
    const item = timeline.items[i]!;
    if (item.kind !== "run") continue;
    const partIndex = item.parts.findIndex((part) => part.kind === "job" && hasJob(part.job, jobId));
    if (partIndex < 0) continue;
    const part = item.parts[partIndex] as JobPart;
    const run: RunItem = { ...item, parts: replaceAt(item.parts, partIndex, { kind: "job", job: updateJob(part.job, jobId, update) }) };
    return { ...timeline, items: replaceAt(timeline.items, i, run) };
  }
  return timeline;
}

function settleTool(steps: Step[], id: string, output: string, isError: boolean): Step[] {
  const index = steps.findIndex((step) => step.kind === "tool" && step.id === id);
  if (index < 0) return steps;
  return replaceAt(steps, index, { ...(steps[index] as ToolStep), output, isError });
}

export function applyEvent(timeline: Timeline, event: StreamEvent): Timeline {
  if (event.kind === "text_delta") {
    if (openRunIndex(timeline.items) < 0) return timeline;
    const { jobId, delta } = event;
    if (jobId) return withJob(timeline, jobId, (job) => (job.status === "running" ? { ...job, draft: job.draft + delta } : job));
    return withOpenRun(timeline, "", (run) => ({ ...run, draft: run.draft + delta }));
  }

  if (event.seq <= timeline.lastSeq) return timeline;
  const next: Timeline = { ...timeline, lastSeq: event.seq };
  const { seq, at } = event;

  switch (event.kind) {
    case "user": {
      const index = openRunIndex(next.items);
      const items =
        index >= 0
          ? replaceAt(next.items, index, closeRun(next.items[index] as RunItem, "aborted", { interrupted: true, endedAt: at }))
          : next.items;
      const run: RunItem = { kind: "run", id: `run-${seq}`, startedAt: at, parts: [], draft: "", status: "running" };
      return { ...next, items: [...items, { kind: "user", id: `user-${seq}`, seq, at, text: event.text }, run] };
    }
    case "run_started":
      return withOpenRun(next, at, (run) => ({ ...run, profile: event.profile, model: event.model, agents: event.agents }));
    case "text": {
      const step: TextStep = { kind: "text", seq, at, text: event.text };
      if (event.jobId) return withJob(next, event.jobId, (job) => ({ ...job, steps: [...job.steps, step], draft: "" }));
      return withOpenRun(next, at, (run) => ({ ...run, parts: [...run.parts, step], draft: "" }));
    }
    case "tool_call": {
      const step: ToolStep = { kind: "tool", id: event.id, seq, at, name: event.name, input: event.input };
      if (event.jobId) return withJob(next, event.jobId, (job) => ({ ...job, steps: [...job.steps, step] }));
      return withOpenRun(next, at, (run) => ({ ...run, parts: [...run.parts, step] }));
    }
    case "tool_result": {
      const { id, output, isError } = event;
      if (event.jobId) return withJob(next, event.jobId, (job) => ({ ...job, steps: settleTool(job.steps, id, output, isError) }));
      return withOpenRun(next, at, (run) => ({ ...run, parts: settleTool(run.parts as Step[], id, output, isError) }));
    }
    case "job_started": {
      const job: Job = {
        jobId: event.jobId,
        botId: event.botId,
        description: event.description,
        prompt: event.prompt,
        status: "running",
        reply: "",
        startedAt: at,
        steps: [],
        draft: "",
      };
      const { parentJobId } = event;
      const run = lastRun(next);
      if (parentJobId && run?.parts.some((part) => part.kind === "job" && hasJob(part.job, parentJobId))) {
        return withJob(next, parentJobId, (parent) => ({ ...parent, steps: [...parent.steps, { kind: "job", seq, at, job }] }));
      }
      return withOpenRun(next, at, (open) => ({ ...open, parts: [...open.parts, { kind: "job", job }] }));
    }
    case "job_finished":
      return withJob(next, event.jobId, (job) => ({
        ...job,
        status: event.status,
        reply: event.reply,
        endedAt: at,
        durationMs: event.durationMs,
        draft: "",
      }));
    case "run_finished":
      return withOpenRun(next, at, (run) =>
        closeRun(run, event.status, {
          detail: event.detail,
          limit: event.limit,
          turns: event.turns,
          durationMs: event.durationMs,
          endedAt: at,
        }),
      );
  }
}

export function applyEvents(timeline: Timeline, events: readonly StreamEvent[]): Timeline {
  return events.reduce(applyEvent, timeline);
}

export function hasOpenRun(timeline: Timeline): boolean {
  return openRunIndex(timeline.items) >= 0;
}

export function closeInterrupted(timeline: Timeline): Timeline {
  const index = openRunIndex(timeline.items);
  if (index < 0) return timeline;
  const run = closeRun(timeline.items[index] as RunItem, "aborted", { interrupted: true });
  return { ...timeline, items: replaceAt(timeline.items, index, run) };
}

export function lastRun(timeline: Timeline): RunItem | undefined {
  for (let i = timeline.items.length - 1; i >= 0; i--) {
    const item = timeline.items[i]!;
    if (item.kind === "run") return item;
  }
  return undefined;
}

export function conversationStatus(timeline: Timeline): ConversationStatus {
  return lastRun(timeline)?.status ?? "idle";
}

export function childJobs(job: Job): Job[] {
  return job.steps.flatMap((step) => (step.kind === "job" ? [step.job] : []));
}

export function jobsOf(run: RunItem): Job[] {
  const withChildren = (job: Job): Job[] => [job, ...childJobs(job).flatMap(withChildren)];
  return run.parts.flatMap((part) => (part.kind === "job" ? withChildren(part.job) : []));
}
