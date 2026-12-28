import type { BotSummary, ConversationSummary, RunningJob } from "../../shared/protocol.ts";

type Conversations = readonly Pick<ConversationSummary, "id" | "running">[] | undefined;
type RunningBot = Pick<BotSummary, "runningJobs">;

// 会話の一覧と bot の一覧は別々の間隔で届く。動いているかは会話の一覧だけで決め、輪と数字を食い違わせない。
export function runningJobsIn(conversationId: string | undefined, conversations: Conversations, bot: RunningBot): RunningJob[] {
  if (!conversations?.some((conversation) => conversation.id === conversationId && conversation.running)) return [];
  return bot.runningJobs.filter((job) => job.conversationId === conversationId);
}

// 畳んだ会話の控え。bot が 0 になった会話は外すので、次に 1 体目が動くとバーがまた開く。変わらなければ同じ集合を返す。
export function stillCollapsed(
  collapsed: ReadonlySet<string>,
  conversations: Conversations,
  bots: readonly RunningBot[] | undefined,
): ReadonlySet<string> {
  const kept = [...collapsed].filter((id) => countRunning(id, conversations, bots) > 0);
  return kept.length === collapsed.size ? collapsed : new Set(kept);
}

// 同じ name の定義が重なると、サーバーは同じ仕事を両方の bot に付けて返すので、仕事の ID で1件にまとめる。
export function countRunning(conversationId: string | undefined, conversations: Conversations, bots: readonly RunningBot[] | undefined): number {
  return new Set((bots ?? []).flatMap((bot) => runningJobsIn(conversationId, conversations, bot)).map((job) => job.jobId)).size;
}

// 変わらなければ同じ集合を返す。
export function withId(ids: ReadonlySet<string>, id: string): ReadonlySet<string> {
  return ids.has(id) ? ids : new Set(ids).add(id);
}

export function withoutId(ids: ReadonlySet<string>, id: string): ReadonlySet<string> {
  return ids.has(id) ? new Set([...ids].filter((other) => other !== id)) : ids;
}
