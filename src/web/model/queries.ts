import { childJobs, type Job, type JobStatus } from "./jobs.ts";
import type { RunItem, Timeline } from "./timeline.ts";

type ConversationStatus = "idle" | JobStatus;

type MessageState = "queued" | "handed" | "canceled";

export function messageState(timeline: Timeline, messageId: string): MessageState | undefined {
  if (timeline.queued.some((message) => message.messageId === messageId)) return "queued";
  if (timeline.canceled.includes(messageId)) return "canceled";
  return timeline.items.some((item) => item.kind === "user" && item.messageId === messageId) ? "handed" : undefined;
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
