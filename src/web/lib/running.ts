import type { BotSummary, ConversationSummary, RunningJob } from "../../shared/protocol.ts";

type Conversations = readonly Pick<ConversationSummary, "id" | "running">[] | undefined;
type RunningBot = Pick<BotSummary, "runningJobs">;

// 会話の一覧と bot の一覧は別々の間隔で届く。動いているかは会話の一覧だけで決め、輪と数字を食い違わせない。
export function runningJobsIn(conversationId: string | undefined, conversations: Conversations, bot: RunningBot): RunningJob[] {
  if (!conversations?.some((conversation) => conversation.id === conversationId && conversation.running)) return [];
  return bot.runningJobs.filter((job) => job.conversationId === conversationId);
}

// 同じ name の定義が重なると、サーバーは同じ仕事を両方の bot に付けて返すので、仕事の ID で1件にまとめる。
export function countRunning(conversationId: string | undefined, conversations: Conversations, bots: readonly RunningBot[] | undefined): number {
  return new Set((bots ?? []).flatMap((bot) => runningJobsIn(conversationId, conversations, bot)).map((job) => job.jobId)).size;
}
