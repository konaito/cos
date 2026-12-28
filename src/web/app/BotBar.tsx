import { BotMessageSquareIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { RunningRing } from "@/components/RunningRing";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { BotSummary, ConversationSummary } from "../../shared/protocol.ts";
import { Link, paths } from "../lib/router.tsx";
import { countRunning, runningJobsIn, stillCollapsed, withId, withoutId } from "../lib/running.ts";

const BAR_ID = "bot-bar";
const accent = "text-violet-600 dark:text-violet-400";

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

type BotBarState = ReturnType<typeof useBotBar>;

export function BotBarToggle({ bar }: { bar: BotBarState }) {
  if (!bar.available) return null;
  const running = bar.count > 0 ? `${bar.count}体のbotが実行中。` : "";
  const label = `${running}アクティビティを${bar.open ? "閉じる" : "開く"}`;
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
      className="ms-auto rounded-full max-sm:gap-1 max-sm:px-2"
    >
      <BotMessageSquareIcon aria-hidden className={accent} />
      {bar.count > 0 && (
        <span aria-hidden className="tabular-nums">
          {bar.count}
        </span>
      )}
    </Button>
  );
}

// 広い画面では右の列にする。狭い画面では右上へ重ね、入力欄を塞がないように、高さを下の帯より上の空きに収める。
// 3.5rem は上の位置（top-14）。長い入力で空きが無くなっても、見出しと中身の少しが見える 6rem は残す（ごく低い画面では 40dvh まで）。
// 空きが 6rem に足りないと入力欄に重なるので、幅を 24rem から 16rem に狭める。幅の式は空きの高さから作る（9.5rem は 3.5rem と 6rem の和。100dvh は画面全体の枠の高さ）。
export function BotBar({ bar }: { bar: BotBarState }) {
  // 閉じている間も中身は残す。開いたカードと読んでいた位置が変わらないようにするため。
  return (
    <aside
      id={BAR_ID}
      data-part="bot-bar"
      aria-label="アクティビティ"
      hidden={!bar.open}
      className={cn(
        "bg-sidebar text-sidebar-foreground border-sidebar-border absolute top-14 right-2 z-20 flex max-h-[max(min(6rem,40dvh),min(50dvh,calc(100%-3.5rem-var(--composer-footer-height,0px))))] w-[min(clamp(16rem,calc((100dvh-9.5rem-var(--composer-footer-height,0px))*999),24rem),calc(100%-1rem))] flex-col rounded-xl border shadow-lg lg:static lg:max-h-none lg:w-80 lg:shrink-0 lg:rounded-none lg:border-y-0 lg:border-r-0 lg:shadow-none xl:w-md",
        !bar.open && "hidden",
      )}
    >
      <h2 className="border-sidebar-border flex h-12 shrink-0 items-center gap-2 border-b px-3 text-sm font-semibold">
        <BotMessageSquareIcon aria-hidden className={cn("size-4", accent)} />
        アクティビティ
      </h2>
      <div data-part="bot-bar-scroll" className="min-h-0 overflow-y-auto">
        <ul className="flex flex-col gap-1 p-2 empty:hidden">
          {bar.entries.map(({ name, jobs }) => {
            const [job, ...others] = jobs;
            return (
              <li key={name} data-bar-bot={name} data-running-jobs={jobs.length}>
                <Link
                  href={paths.conversation(job!.conversationId, job!.jobId)}
                  onClick={bar.reveal}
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
        <div ref={bar.setHost} />
      </div>
    </aside>
  );
}
