export type ThreadGroupKey = "attention" | "today" | "yesterday" | "earlier";

export type ThreadGroup<T> = { key: ThreadGroupKey; label: string; threads: T[] };

type Grouped = { updatedAt: Date; attention?: unknown; problem?: string | undefined };

const LABEL: Record<ThreadGroupKey, string> = { attention: "要確認", today: "今日", yesterday: "昨日", earlier: "それ以前" };

// 行に印（対応待ちの印か黄色い三角）が出る条件と同じにする。
const isMarked = (thread: Grouped) => thread.attention !== undefined || thread.problem !== undefined;

export function groupThreads<T extends Grouped>(threads: readonly T[], now = new Date(), held: (thread: T) => boolean = () => false): ThreadGroup<T>[] {
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  const dayOf = ({ updatedAt }: Grouped): ThreadGroupKey => {
    if (updatedAt.getTime() >= startOfToday) return "today";
    if (updatedAt.getTime() >= startOfYesterday) return "yesterday";
    return "earlier";
  };
  const groups: ThreadGroup<T>[] = [];
  const add = (key: ThreadGroupKey, thread: T) => {
    const last = groups.at(-1);
    if (last?.key === key) last.threads.push(thread);
    else groups.push({ key, label: LABEL[key], threads: [thread] });
  };
  const needs = (thread: T) => isMarked(thread) || held(thread);
  for (const thread of threads.filter(needs)) add("attention", thread);
  for (const thread of threads.filter((thread) => !needs(thread))) add(dayOf(thread), thread);
  return groups;
}
