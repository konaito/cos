import { useEffect, useState } from "react";
import type { BotSummary, ConversationSummary } from "../../shared/protocol.ts";
import { countRunning, runningJobsIn, stillCollapsed, withId, withoutId } from "../lib/running.ts";

// いま開いている会話に bot の仕事があれば、右のバー（アクティビティ）を開ける。動き始めるか #job- で指されると開き、閉じるまで開いたままにする。
// 動いている間に畳んだかどうかは、その会話で 0 体になるまで覚える。
export function useBotBar(conversationId: string | undefined, hash: string, conversations: ConversationSummary[] | undefined, bots: BotSummary[] | undefined) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [kept, setKept] = useState<ReadonlySet<string>>(() => new Set());
  // 会話の画面が、仕事のある会話の ID を知らせる。
  const [withJobs, report] = useState<string>();
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [request, setRequest] = useState(0);
  useEffect(() => setCollapsed((current) => stillCollapsed(current, conversations, bots)), [conversations, bots]);

  const count = countRunning(conversationId, conversations, bots);
  const entries = (bots ?? [])
    .map((bot) => ({ name: bot.name, jobs: runningJobsIn(conversationId, conversations, bot) }))
    .filter((entry) => entry.jobs.length > 0);
  const available = conversationId !== undefined && (count > 0 || withJobs === conversationId);
  const opensItself = count > 0 && !collapsed.has(conversationId!);
  const open = available && (opensItself || kept.has(conversationId));

  useEffect(() => {
    if (opensItself) setKept((current) => withId(current, conversationId!));
  }, [opensItself, conversationId]);
  useEffect(() => {
    if (conversationId === undefined || !hash.startsWith("#job-")) return;
    setKept((current) => withId(current, conversationId));
    setCollapsed((current) => withoutId(current, conversationId));
  }, [conversationId, hash, request]);

  const toggle = () => {
    const id = conversationId!;
    setKept((current) => (open ? withoutId(current, id) : withId(current, id)));
    setCollapsed((current) => (open && count > 0 ? withId(current, id) : withoutId(current, id)));
  };
  const reveal = () => setRequest((value) => value + 1);
  return { count, entries, available, open, toggle, host, setHost, request, reveal, report };
}

export type BotBarState = ReturnType<typeof useBotBar>;
