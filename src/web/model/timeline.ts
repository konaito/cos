import { imagePath, type LimitInfo, type RunStatus, type StreamEvent } from "../../shared/protocol.ts";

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
  steps: Step[];
  draft: string;
  detached?: true;
};

function closeJob(job: Job, status: RunStatus, endedAt?: string): Job {
  if (job.detached) return job;
  const steps = job.steps.map((step) => (step.kind === "job" ? { ...step, job: closeJob(step.job, status, endedAt) } : step));
  return job.status === "running" ? { ...job, steps, status, draft: "", endedAt } : { ...job, steps };
}

export type JobPart = { kind: "job"; job: Job };
export type RunPart = TextStep | ToolStep | JobPart;

export type RunItem = {
  kind: "run";
  id: string;
  runId: string;
  startedAt: string;
  fromNotices?: true;
  continued?: true;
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
  held?: true;
};

// previews は、この画面が送った画像の手元の控え。sending は、サーバーの記録がまだ届いていない。どちらも画面だけが持つ。
export type UserItem = { kind: "user"; id: string; seq: number; at: string; text: string; images?: string[]; messageId?: string; previews?: string[]; sending?: true };
export type Item = UserItem | RunItem;

// images は、画像の URL。サーバーから読んだ分は /api/images/、送る前の分はデータの URL。
export type QueuedMessage = { messageId: string; text: string; images?: string[] };

const pictured = (names: string[] | undefined) => (names?.length ? { images: names.map(imagePath) } : {});

export type Timeline = { items: Item[]; queued: readonly QueuedMessage[]; canceled: readonly string[]; lastSeq: number };

export type ConversationStatus = "idle" | JobStatus;

export const EMPTY_TIMELINE: Timeline = { items: [], queued: [], canceled: [], lastSeq: 0 };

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
    parts: abandonTools(run.parts).map((part) =>
      part.kind === "job" ? { kind: "job", job: closeJob(part.job, status, extra.endedAt) } : part,
    ),
  };
}

function abandonTools(parts: RunPart[]): RunPart[] {
  if (!parts.some((part) => part.kind === "tool" && part.output === undefined)) return parts;
  return parts.map((part) => (part.kind === "tool" && part.output === undefined ? { ...part, abandoned: true } : part));
}

function closeOpenRun(items: Item[], status: RunStatus, extra: Partial<RunItem>): Item[] {
  const index = openRunIndex(items);
  if (index < 0) return items;
  const open = items[index] as RunItem;
  return items.map((item, i) => {
    if (i === index) return closeRun(open, status, extra);
    if (item.kind !== "run" || item.runId !== open.runId) return item;
    const parts = abandonTools(item.parts);
    return parts === item.parts ? item : { ...item, parts };
  });
}

function newRun(seq: number, at: string): RunItem {
  return { kind: "run", id: `run-${seq}`, runId: `run-${seq}`, startedAt: at, parts: [], draft: "", status: "running" };
}

function beginRun(timeline: Timeline, seq: number, at: string, before: UserItem[], extra: Partial<RunItem> = {}): Timeline {
  const items = closeOpenRun(timeline.items, "aborted", { interrupted: true, endedAt: at });
  return { ...timeline, items: [...items, ...before, { ...newRun(seq, at), ...extra }] };
}

function insertDuring(timeline: Timeline, user: UserItem): Timeline {
  const index = openRunIndex(timeline.items);
  if (index < 0) return beginRun(timeline, user.seq, user.at, [user]);
  const open = timeline.items[index] as RunItem;
  const before = timeline.items.slice(0, index);
  if (open.parts.length === 0) return { ...timeline, items: [...before, user, open] };
  const rest: RunItem = { ...open, id: `run-${user.seq}`, startedAt: user.at, parts: [], fromNotices: undefined };
  return { ...timeline, items: [...before, { ...open, status: "done", continued: true, draft: "" }, user, rest] };
}

function withOpenRun(timeline: Timeline, at: string, update: (run: RunItem) => RunItem): Timeline {
  const index = openRunIndex(timeline.items);
  if (index >= 0) {
    return { ...timeline, items: replaceAt(timeline.items, index, update(timeline.items[index] as RunItem)) };
  }
  return { ...timeline, items: [...timeline.items, update(newRun(timeline.lastSeq + 1, at))] };
}

export function hasJob(job: Job, jobId: string): boolean {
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

function withLastRun(timeline: Timeline, at: string, update: (run: RunItem) => RunItem): Timeline {
  const index = timeline.items.findLastIndex((item) => item.kind === "run");
  if (index < 0) return withOpenRun(timeline, at, update);
  return { ...timeline, items: replaceAt(timeline.items, index, update(timeline.items[index] as RunItem)) };
}

type ToolResult = Pick<Extract<StreamEvent, { kind: "tool_result" }>, "output" | "isError" | "omitted">;

function settleRunTool(timeline: Timeline, id: string, result: ToolResult): Timeline {
  const index = timeline.items.findLastIndex(
    (item) => item.kind === "run" && item.parts.some((part) => part.kind === "tool" && part.id === id),
  );
  if (index < 0) return timeline;
  const run = timeline.items[index] as RunItem;
  return { ...timeline, items: replaceAt(timeline.items, index, { ...run, parts: settleTool(run.parts, id, result) }) };
}

function settleTool<T extends Step | RunPart>(steps: T[], id: string, { output, isError, omitted }: ToolResult): T[] {
  const index = steps.findIndex((step) => step.kind === "tool" && step.id === id);
  if (index < 0) return steps;
  return replaceAt(steps, index, { ...steps[index]!, output, isError, ...(omitted ? { omitted } : {}) });
}

function withoutMessage(queued: readonly QueuedMessage[], messageId: string): readonly QueuedMessage[] {
  return queued.some((message) => message.messageId === messageId) ? queued.filter((message) => message.messageId !== messageId) : queued;
}

export type MessageState = "queued" | "handed" | "canceled";

export function messageState(timeline: Timeline, messageId: string): MessageState | undefined {
  if (timeline.queued.some((message) => message.messageId === messageId)) return "queued";
  if (timeline.canceled.includes(messageId)) return "canceled";
  return timeline.items.some((item) => item.kind === "user" && item.messageId === messageId) ? "handed" : undefined;
}

export function applyEvent(timeline: Timeline, event: StreamEvent): Timeline {
  if (event.kind === "text_delta") {
    const { jobId, delta } = event;
    if (jobId) return withJob(timeline, jobId, (job) => (job.status === "running" ? { ...job, draft: job.draft + delta } : job));
    if (openRunIndex(timeline.items) < 0) return timeline;
    return withOpenRun(timeline, "", (run) => ({ ...run, draft: run.draft + delta }));
  }

  if (event.seq <= timeline.lastSeq) return timeline;
  const next: Timeline = { ...timeline, lastSeq: event.seq };
  const { seq, at } = event;

  switch (event.kind) {
    case "user_queued": {
      const { messageId, text, images } = event;
      return messageState(next, messageId) ? next : { ...next, queued: [...next.queued, { messageId, text, ...pictured(images) }] };
    }
    case "user_canceled":
      return { ...next, queued: withoutMessage(next.queued, event.messageId), canceled: [...next.canceled, event.messageId] };
    case "user": {
      const { messageId, text, images } = event;
      const user: UserItem = { kind: "user", id: `user-${seq}`, seq, at, text, messageId, ...pictured(images) };
      const dequeued = messageId === undefined ? next : { ...next, queued: withoutMessage(next.queued, messageId) };
      return event.during ? insertDuring(dequeued, user) : beginRun(dequeued, seq, at, [user]);
    }
    case "notices":
      return event.during ? next : beginRun(next, seq, at, [], event.jobIds.length > 0 ? { fromNotices: true } : {});
    case "run_started":
      return withOpenRun(next, at, (run) => ({ ...run, profile: event.profile, model: event.model, agents: event.agents }));
    case "text": {
      const step: TextStep = { kind: "text", seq, at, text: event.text };
      if (event.jobId) return withJob(next, event.jobId, (job) => ({ ...job, steps: [...job.steps, step], draft: "" }));
      return withOpenRun(next, at, (run) => ({ ...run, parts: [...run.parts, step], draft: "" }));
    }
    case "tool_call": {
      const step: ToolStep = { kind: "tool", id: event.id, seq, at, name: event.name, input: event.input, ...(event.omitted ? { omitted: true as const } : {}) };
      if (event.jobId) return withJob(next, event.jobId, (job) => ({ ...job, steps: [...job.steps, step] }));
      return withOpenRun(next, at, (run) => ({ ...run, parts: [...run.parts, step] }));
    }
    case "tool_result": {
      const { id } = event;
      if (event.jobId) return withJob(next, event.jobId, (job) => ({ ...job, steps: settleTool(job.steps, id, event) }));
      return settleRunTool(next, id, event);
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
        detached: event.detached,
      };
      const { parentJobId } = event;
      if (parentJobId && findJob(next, parentJobId)) {
        return withJob(next, parentJobId, (parent) => ({ ...parent, steps: [...parent.steps, { kind: "job", seq, at, job }] }));
      }
      const attach = event.detached ? withLastRun : withOpenRun;
      return attach(next, at, (run) => ({ ...run, parts: [...run.parts, { kind: "job", job }] }));
    }
    case "job_message": {
      const step: MessageStep = { kind: "message", seq, at, text: event.text };
      return withJob(next, event.jobId, (job) => ({ ...job, steps: [...job.steps, step] }));
    }
    case "job_resumed":
      return withJob(next, event.jobId, (job) => ({ ...job, status: "running", reply: "", startedAt: at, endedAt: undefined, durationMs: undefined }));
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
      return {
        ...next,
        items: closeOpenRun(withOpenRun(next, at, (run) => run).items, event.status, {
          detail: event.detail,
          limit: event.limit,
          turns: event.turns,
          durationMs: event.durationMs,
          endedAt: at,
          interrupted: event.interrupted,
          held: event.held,
        }),
      };
  }
}

export function applyEvents(timeline: Timeline, events: readonly StreamEvent[]): Timeline {
  return events.reduce(applyEvent, timeline);
}

export function hasOpenRun(timeline: Timeline): boolean {
  return openRunIndex(timeline.items) >= 0;
}

export function closeInterrupted(timeline: Timeline): Timeline {
  if (!hasOpenRun(timeline)) return timeline;
  return { ...timeline, items: closeOpenRun(timeline.items, "aborted", { interrupted: true }) };
}

const withoutJobDrafts = (job: Job): Job => ({
  ...job,
  draft: "",
  steps: job.steps.map((step) => (step.kind === "job" ? { ...step, job: withoutJobDrafts(step.job) } : step)),
});

// 書きかけの文は記録に残らないので、流れから離れている間の分は届かない。つなぐ前に捨てないと、抜けた前後がつながって出る。
export function withoutDrafts(timeline: Timeline): Timeline {
  const items = timeline.items.map((item) =>
    item.kind === "run" && (item.draft !== "" || jobsOf(item).some((job) => job.draft !== ""))
      ? { ...item, draft: "", parts: item.parts.map((part) => (part.kind === "job" ? { ...part, job: withoutJobDrafts(part.job) } : part)) }
      : item,
  );
  return { ...timeline, items };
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

// 会話の中で CoS が立てた bot の仕事。bot の下の仕事は、親の steps の中にある。
export function rootJobs(timeline: Timeline): Job[] {
  return timeline.items.flatMap((item) => (item.kind === "run" ? item.parts.flatMap((part) => (part.kind === "job" ? [part.job] : [])) : []));
}

function allJobs(timeline: Timeline): Job[] {
  return timeline.items.flatMap((item) => (item.kind === "run" ? jobsOf(item) : []));
}

export function findJob(timeline: Timeline, jobId: string): Job | undefined {
  return allJobs(timeline).find((job) => job.jobId === jobId);
}

export function runningJobsOf(timeline: Timeline): number {
  return allJobs(timeline).filter((job) => job.status === "running").length;
}
