import type { ThreadMessageLike } from "@assistant-ui/react";
import type { Job, ToolStep } from "./jobs.ts";
import { conversationStatus, messageState } from "./queries.ts";
import type { Item, QueuedMessage, RunItem, Timeline } from "./timeline.ts";

export const DELEGATE_TOOL = "delegate";

type Part = Exclude<ThreadMessageLike["content"], string>[number];
type JsonObject = Extract<Part, { type: "tool-call" }>["args"];

export type RunMeta = { run: RunItem };
type UserMeta = { images?: string[] };
export type DelegateArtifact = { kind: "job"; job: Job };
export type ToolArtifact = { kind: "tool"; step: ToolStep };

function statusOf(run: RunItem): NonNullable<ThreadMessageLike["status"]> {
  if (run.status === "running") return { type: "running" };
  if (run.status === "done") return { type: "complete", reason: "stop" };
  if (run.status === "aborted") return { type: "incomplete", reason: "cancelled" };
  return { type: "incomplete", reason: "error", error: run.detail ?? run.status };
}

function asArgs(input: unknown): JsonObject {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as JsonObject;
  return { value: input === undefined ? null : input } as JsonObject;
}

function jobPart(job: Job): Part {
  const artifact: DelegateArtifact = { kind: "job", job };
  return {
    type: "tool-call",
    toolCallId: job.jobId,
    toolName: DELEGATE_TOOL,
    args: { botId: job.botId, description: job.description, prompt: job.prompt },
    result: job.status === "running" ? undefined : { status: job.status, reply: job.reply },
    isError: job.status !== "running" && job.status !== "done",
    artifact,
  };
}

function toolPart(step: ToolStep): Part {
  const artifact: ToolArtifact = { kind: "tool", step };
  return {
    type: "tool-call",
    toolCallId: step.id,
    toolName: step.name,
    args: asArgs(step.input),
    result: step.output,
    isError: step.isError === true,
    artifact,
  };
}

export function convertItem(item: Item): ThreadMessageLike {
  if (item.kind === "user") {
    // 画像は content に入れない。assistant-ui は、相対の URL の画像を捨てる。
    const custom: UserMeta = { images: item.images };
    return { role: "user", id: item.id, createdAt: new Date(item.at), content: item.text === "" ? [] : [{ type: "text", text: item.text }], metadata: { custom } };
  }
  const content: Part[] = item.parts.map((part) => {
    if (part.kind === "text") return { type: "text", text: part.text };
    if (part.kind === "job") return jobPart(part.job);
    return toolPart(part);
  });
  if (item.draft !== "") content.push({ type: "text", text: item.draft });
  const meta: RunMeta = { run: item };
  return {
    role: "assistant",
    id: item.id,
    createdAt: new Date(item.startedAt),
    status: statusOf(item),
    content,
    metadata: { custom: meta },
  };
}

type QueueItem = { id: string; prompt: string; parts: { type: "text"; text: string }[] };

// 入力欄の上に並べる待ちの文。まだ記録に無い文は、返事の途中か、前に待ちがあるときだけ足す。
export function queueItemsOf(timeline: Timeline, unrecorded: readonly QueuedMessage[]): QueueItem[] {
  const { queued } = timeline;
  const holding = conversationStatus(timeline) === "running" || queued.length > 0;
  const sending = holding ? unrecorded.filter((message) => messageState(timeline, message.messageId) === undefined) : [];
  return [...queued, ...sending].map(({ messageId, text, images }) => {
    const shown = images ? `${text}（画像${images.length}枚）` : text;
    return { id: messageId, prompt: shown, parts: [{ type: "text", text: shown }] };
  });
}
