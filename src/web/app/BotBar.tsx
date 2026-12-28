import { BotMessageSquareIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { RunningRing } from "@/components/RunningRing";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { BotSummary, ConversationSummary } from "../../shared/protocol.ts";
import { Link, paths } from "../lib/router.tsx";
import { countRunning, runningJobsIn, stillCollapsed } from "../lib/running.ts";

const BAR_ID = "bot-bar";
const accent = "text-violet-600 dark:text-violet-400";

// いま開いている会話で bot が動いている間だけ、右のバーがある。畳んだかどうかは、その会話で 0 体になるまで覚える。
export function useBotBar(conversationId: string | undefined, conversations: ConversationSummary[] | undefined, bots: BotSummary[] | undefined) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => setCollapsed((current) => stillCollapsed(current, conversations, bots)), [conversations, bots]);

  const count = countRunning(conversationId, conversations, bots);
  const entries = (bots ?? [])
    .map((bot) => ({ name: bot.name, jobs: runningJobsIn(conversationId, conversations, bot) }))
    .filter((entry) => entry.jobs.length > 0);
  const open = count > 0 && !collapsed.has(conversationId!);
  const toggle = () =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(conversationId!)) next.add(conversationId!);
      return next;
    });
  return { count, entries, open, toggle };
}

type BotBarState = ReturnType<typeof useBotBar>;

export function BotBarToggle({ bar }: { bar: BotBarState }) {
  if (bar.count === 0) return null;
  const label = `${bar.count}体のbotが実行中。botのバーを${bar.open ? "閉じる" : "開く"}`;
  return (
    <Button
      variant="outline"
      data-testid="toggle-bot-bar"
      data-running-count={bar.count}
      aria-expanded={bar.open}
      aria-controls={bar.open ? BAR_ID : undefined}
      aria-label={label}
      title={label}
      onClick={bar.toggle}
      className="ms-auto rounded-full"
    >
      <BotMessageSquareIcon aria-hidden className={accent} />
      <span aria-hidden className="tabular-nums">
        {bar.count}
      </span>
    </Button>
  );
}

// 広い画面では右の列にする。狭い画面では入力欄を塞がないように、右上へ重ねる。
export function BotBar({ bar }: { bar: BotBarState }) {
  if (!bar.open) return null;
  return (
    <aside
      id={BAR_ID}
      data-part="bot-bar"
      aria-label="動いているbot"
      className="bg-sidebar text-sidebar-foreground border-sidebar-border absolute top-14 right-2 z-20 flex max-h-[40dvh] w-64 flex-col rounded-xl border shadow-lg lg:static lg:max-h-none lg:shrink-0 lg:rounded-none lg:border-y-0 lg:border-r-0 lg:shadow-none"
    >
      <h2 className="border-sidebar-border flex h-12 shrink-0 items-center gap-2 border-b px-3 text-sm font-semibold">
        <BotMessageSquareIcon aria-hidden className={cn("size-4", accent)} />
        動いているbot
      </h2>
      <ul data-part="bot-bar-scroll" className="flex min-h-0 flex-col gap-1 overflow-y-auto p-2">
        {bar.entries.map(({ name, jobs }) => {
          const [job, ...others] = jobs;
          return (
            <li key={name} data-bar-bot={name} data-running-jobs={jobs.length}>
              <Link
                href={paths.conversation(job!.conversationId, job!.jobId)}
                className="hover:bg-sidebar-accent focus-visible:ring-sidebar-ring flex items-center gap-2 rounded-md p-2 text-sm outline-none focus-visible:ring-2"
              >
                <RunningRing count={jobs.length} />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5 leading-tight">
                  <span className="truncate">{name}</span>
                  <span className="text-muted-foreground truncate text-xs">
                    {job!.description}
                    {others.length > 0 && `、ほか${others.length}件`}
                  </span>
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </aside>
  );
}
