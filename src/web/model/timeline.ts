import { filePath, imagePath, type Attached, type Draft, type LimitInfo, type RunStatus, type StreamEvent } from "../../shared/protocol.ts";
import { applyCommand, type Commands } from "./commands.ts";
import {
  closeJob,
  hasJob,
  settleTool,
  updateJob,
  withoutJobDrafts,
  type Job,
  type JobPart,
  type JobStatus,
  type MessageStep,
  type TextStep,
  type ToolResult,
  type ToolStep,
} from "./jobs.ts";
import { findJob, jobsOf, messageState } from "./queries.ts";

type RunPart = TextStep | ToolStep | JobPart;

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
  paused?: boolean;
  held?: true;
  // やり直した返事。
  retried?: true;
  // サーバーの知らせから出来た枠。返事ではない。
  notice?: true;
  // エラーで終わった返事の run_finished の番号。この番号を指して、やり直しを頼む。
  retrySeq?: number;
};

// previews は、この画面が送った画像の手元の控え。sending は、サーバーの記録がまだ届いていない。どちらも画面だけが持つ。
export type UserItem = { kind: "user"; id: string; seq: number; at: string; text: string; images?: string[]; files?: FileRef[]; messageId?: string; previews?: string[]; sending?: true };
export type Item = UserItem | RunItem;

// images と files の src は URL。サーバーから読んだ分は /api/images/ と /api/uploads/、送る前の分はデータの URL。
export type FileRef = { name: string; src: string };
export type QueuedMessage = { messageId: string; text: string; images?: string[]; files?: FileRef[] };

const shownOf = ({ images, files }: Attached) => ({
  ...(images?.length ? { images: images.map(imagePath) } : {}),
  ...(files?.length ? { files: files.map(({ name, stored }) => ({ name, src: filePath(stored) })) } : {}),
});

// finishedAt は、受け取った返事と bot の終わりの時刻。未読の元の完了が画面に届いたかを、消すときに使う。
// ターミナルで続けた分は古い時刻のまま後から届くので、時刻の新しさでは分からない。
export type Timeline = { items: Item[]; queued: readonly QueuedMessage[]; canceled: readonly string[]; lastSeq: number; finishedAt: readonly string[]; commands: Commands };

export const EMPTY_TIMELINE: Timeline = { items: [], queued: [], canceled: [], lastSeq: 0, finishedAt: [], commands: {} };

function openRunIndex(items: Item[]): number {
  const last = items.length - 1;
  const item = items[last];
  return item?.kind === "run" && item.status === "running" ? last : -1;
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
    return { ...timeline, items: timeline.items.with(index, update(timeline.items[index] as RunItem)) };
  }
  return { ...timeline, items: [...timeline.items, update(newRun(timeline.lastSeq + 1, at))] };
}

function withJob(timeline: Timeline, jobId: string, update: (job: Job) => Job): Timeline {
  for (let i = timeline.items.length - 1; i >= 0; i--) {
    const item = timeline.items[i]!;
    if (item.kind !== "run") continue;
    const partIndex = item.parts.findIndex((part) => part.kind === "job" && hasJob(part.job, jobId));
    if (partIndex < 0) continue;
    const part = item.parts[partIndex] as JobPart;
    const run: RunItem = { ...item, parts: item.parts.with(partIndex, { kind: "job", job: updateJob(part.job, jobId, update) }) };
    return { ...timeline, items: timeline.items.with(i, run) };
  }
  return timeline;
}

// 仕事の中の出来事なら仕事に、そうでなければ開いている返事に足す。文が届いたら、書きかけは捨てる。
function addStep(timeline: Timeline, jobId: string | undefined, step: TextStep | ToolStep): Timeline {
  const draft = step.kind === "text" ? { draft: "" } : {};
  if (jobId) return withJob(timeline, jobId, (job) => ({ ...job, steps: [...job.steps, step], ...draft }));
  return withOpenRun(timeline, step.at, (run) => ({ ...run, parts: [...run.parts, step], ...draft }));
}

function withLastRun(timeline: Timeline, at: string, update: (run: RunItem) => RunItem): Timeline {
  const index = timeline.items.findLastIndex((item) => item.kind === "run");
  if (index < 0) return withOpenRun(timeline, at, update);
  return { ...timeline, items: timeline.items.with(index, update(timeline.items[index] as RunItem)) };
}

function settleRunTool(timeline: Timeline, id: string, result: ToolResult): Timeline {
  const index = timeline.items.findLastIndex(
    (item) => item.kind === "run" && item.parts.some((part) => part.kind === "tool" && part.id === id),
  );
  if (index < 0) return timeline;
  const run = timeline.items[index] as RunItem;
  return { ...timeline, items: timeline.items.with(index, { ...run, parts: settleTool(run.parts, id, result) }) };
}

function withoutMessage(queued: readonly QueuedMessage[], messageId: string): readonly QueuedMessage[] {
  return queued.some((message) => message.messageId === messageId) ? queued.filter((message) => message.messageId !== messageId) : queued;
}

export function applyEvent(timeline: Timeline, event: StreamEvent): Timeline {
  if (event.kind === "text_delta") {
    const { jobId, delta } = event;
    if (jobId) return withJob(timeline, jobId, (job) => (job.status === "running" ? { ...job, draft: job.draft + delta } : job));
    if (openRunIndex(timeline.items) < 0) return timeline;
    return withOpenRun(timeline, "", (run) => ({ ...run, draft: run.draft + delta }));
  }

  if (event.seq <= timeline.lastSeq) return timeline;
  const { seq, at } = event;
  const finished = event.kind === "run_finished" || event.kind === "job_finished";
  const next: Timeline = { ...timeline, lastSeq: seq, finishedAt: finished ? [...timeline.finishedAt, at] : timeline.finishedAt };

  switch (event.kind) {
    case "user_queued": {
      const { messageId, text } = event;
      return messageState(next, messageId) ? next : { ...next, queued: [...next.queued, { messageId, text, ...shownOf(event) }] };
    }
    case "user_canceled":
      return { ...next, queued: withoutMessage(next.queued, event.messageId), canceled: [...next.canceled, event.messageId] };
    case "user": {
      const { messageId, text } = event;
      const user: UserItem = { kind: "user", id: `user-${seq}`, seq, at, text, messageId, ...shownOf(event) };
      const dequeued = messageId === undefined ? next : { ...next, queued: withoutMessage(next.queued, messageId) };
      return event.during ? insertDuring(dequeued, user) : beginRun(dequeued, seq, at, [user]);
    }
    case "notices":
      return event.during ? next : beginRun(next, seq, at, [], { ...(event.jobIds.length + (event.commandIds?.length ?? 0) > 0 ? { fromNotices: true } : {}), ...(event.retry ? { retried: true } : {}) });
    case "run_started":
      return withOpenRun(next, at, (run) => ({ ...run, profile: event.profile, model: event.model, agents: event.agents }));
    case "text":
      return addStep(next, event.jobId, { kind: "text", seq, at, text: event.text });
    case "tool_call":
      return addStep(next, event.jobId, { kind: "tool", id: event.id, seq, at, name: event.name, input: event.input, ...(event.omitted ? { omitted: true } : {}) });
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
        estimate: event.estimate,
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
      return withJob(next, event.jobId, (job) => ({ ...job, status: "running", reply: "", startedAt: at, endedAt: undefined, durationMs: undefined, sleptMs: undefined, estimate: event.estimate ?? job.estimate }));
    case "job_slept":
      return withJob(next, event.jobId, (job) => ({ ...job, sleptMs: (job.sleptMs ?? 0) + event.ms }));
    case "job_finished":
      return withJob(next, event.jobId, (job) => ({
        ...job,
        status: event.status,
        reply: event.reply,
        endedAt: at,
        durationMs: event.durationMs,
        draft: "",
      }));
    case "command_started":
    case "command_output":
    case "command_finished":
    case "command_cleared":
      return { ...next, commands: applyCommand(next.commands, event) };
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
          paused: event.paused,
          held: event.held,
          notice: event.notice ? true : undefined,
          retrySeq: event.status === "error" && !event.notice && !event.interrupted && !event.paused ? seq : undefined,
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

// 書きかけの文は記録に残らないので、流れから離れている間の分は届かない。つなぐ前に捨てないと、抜けた前後がつながって出る。
export function withoutDrafts(timeline: Timeline): Timeline {
  const items = timeline.items.map((item) =>
    item.kind === "run" && (item.draft !== "" || jobsOf(item).some((job) => job.draft !== ""))
      ? { ...item, draft: "", parts: item.parts.map((part) => (part.kind === "job" ? { ...part, job: withoutJobDrafts(part.job) } : part)) }
      : item,
  );
  return { ...timeline, items };
}

// サーバーが持つ途中までの本文で、手元の書きかけを置き換える。
export function withDrafts(timeline: Timeline, drafts: readonly Draft[]): Timeline {
  return applyEvents(
    withoutDrafts(timeline),
    drafts.map(({ jobId, text }) => ({ kind: "text_delta", delta: text, jobId, seq: null })),
  );
}
