"use client";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { AiSearch } from "@/components/AiSearch";
import { AttentionMark } from "@/components/AttentionMark";
import { RunningRing } from "@/components/RunningRing";
import { cn } from "@/lib/utils";
import { Link } from "@/lib/router";
import { PlusIcon, SearchIcon, TriangleAlertIcon } from "lucide-react";
import type { AttentionKind } from "../../../../shared/attention.ts";
import { SEARCH_QUERY_LIMIT } from "../../../../shared/search.ts";
import { withReason } from "../../../../shared/reason.ts";
import { useAiSearch } from "../../../model/useAiSearch.ts";
import { Fragment, useMemo, useState, type ComponentPropsWithoutRef, type FC } from "react";

export type ThreadListEntry = {
  id: string;
  href: string;
  title: string;
  updatedAt: Date;
  status: string;
  running: boolean;
  runningBots: number;
  problem?: string | undefined;
  attention?: { kind: AttentionKind; label: string } | undefined;
};

const startOfLocalDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

const dateGroupLabel = (date: Date, startOfToday: number, startOfYesterday: number): string => {
  if (date.getTime() >= startOfToday) return "今日";
  if (date.getTime() >= startOfYesterday) return "昨日";
  return "それ以前";
};

const groupByDay = (threads: readonly ThreadListEntry[]): { label: string; threads: ThreadListEntry[] }[] => {
  const now = new Date();
  const startOfToday = startOfLocalDay(now);
  const startOfYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  const groups: { label: string; threads: ThreadListEntry[] }[] = [];
  for (const thread of threads) {
    const label = dateGroupLabel(thread.updatedAt, startOfToday, startOfYesterday);
    const last = groups.at(-1);
    if (last?.label === label) last.threads.push(thread);
    else groups.push({ label, threads: [thread] });
  }
  return groups;
};

export const ThreadListNew: FC<ComponentPropsWithoutRef<typeof Button>> = ({ className, ...props }) => {
  return (
    <Button
      variant="ghost"
      data-slot="aui_thread-list-new"
      className={cn("border-border bg-background data-active:bg-sidebar-active data-active:hover:bg-sidebar-active h-8 w-full justify-start gap-2 px-2.5 text-sm font-medium", className)}
      {...props}
    >
      <PlusIcon data-slot="aui_thread-list-new-icon" className="size-4 shrink-0" />
      <span data-slot="aui_thread-list-new-label" className="whitespace-nowrap">
        新しい会話
      </span>
    </Button>
  );
};

const ThreadListSearch: FC<{ value: string; onValueChange: (value: string) => void; onSubmit: () => void }> = ({ value, onValueChange, onSubmit }) => {
  return (
    <div data-slot="aui_thread-list-search" className="relative px-0.5 py-1">
      <SearchIcon
        data-slot="aui_thread-list-search-icon"
        className="text-muted-foreground pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2"
      />
      <Input
        type="search"
        value={value}
        onChange={(event) => onValueChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
          // WebKit は、変換を確定する Enter を isComposing が false のまま届ける。keyCode は 229 になる。
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          onSubmit();
        }}
        maxLength={SEARCH_QUERY_LIMIT}
        aria-label="会話を検索"
        placeholder="会話を検索"
        className="h-8 ps-8 text-sm"
      />
    </div>
  );
};

const ThreadListSkeleton: FC = () => {
  return (
    <div role="status" aria-label="会話の一覧を読み込んでいます" className="flex flex-col gap-0.5">
      {Array.from({ length: 5 }, (_, i) => (
        <div key={i} aria-hidden="true" data-slot="aui_thread-list-skeleton-wrapper" className="flex h-8 items-center px-2.5">
          <Skeleton data-slot="aui_thread-list-skeleton" className="h-3.5 w-full motion-reduce:animate-none" />
        </div>
      ))}
    </div>
  );
};

const ThreadListItem: FC<{ thread: ThreadListEntry; active: boolean }> = ({ thread, active }) => {
  return (
    <Link
      href={thread.href}
      title={thread.title}
      data-slot="aui_thread-list-item"
      data-conversation-link={thread.id}
      data-status={thread.status}
      data-active={active ? "true" : undefined}
      aria-current={active ? "page" : undefined}
      className="hover:bg-accent data-active:bg-sidebar-active data-active:hover:bg-sidebar-active flex h-8 items-center rounded-md px-2.5 text-sm transition-colors"
    >
      {thread.running && <RunningRing count={thread.runningBots} className="me-1.5" />}
      <span data-slot="aui_thread-list-item-title" className="min-w-0 flex-1 truncate">
        {thread.title}
      </span>
      {thread.attention ? (
        <AttentionMark kind={thread.attention.kind} label={thread.attention.label} className="ms-1.5" />
      ) : (
        thread.problem && <TriangleAlertIcon role="img" aria-label={thread.problem} className="ms-1.5 size-3.5 shrink-0 text-icon-waiting" />
      )}
    </Link>
  );
};

export const ThreadList: FC<{
  threads: readonly ThreadListEntry[] | undefined;
  error: string | undefined;
  activeId: string | undefined;
}> = ({ threads, error, activeId }) => {
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const ai = useAiSearch(search.trim());
  const titles = useMemo(() => new Map((threads ?? []).map((thread) => [thread.id, thread.title])), [threads]);
  const groups = useMemo(
    () => groupByDay((threads ?? []).filter((thread) => thread.title.toLowerCase().includes(query))),
    [threads, query],
  );

  if (!threads) {
    if (!error) return <ThreadListSkeleton />;
    return <p className="text-muted-foreground px-2.5 py-4 text-sm">{withReason("会話の一覧を読み込めませんでした", error)}</p>;
  }
  if (threads.length === 0) return <p className="text-muted-foreground px-2.5 py-2 text-sm">会話はまだありません</p>;

  return (
    <nav aria-label="会話の一覧" data-slot="aui_thread-list-root" data-part="conversation-list" className="flex flex-col gap-0.5">
      <ThreadListSearch value={search} onValueChange={setSearch} onSubmit={ai.run} />
      {groups.length === 0 && (
        <p data-slot="aui_thread-list-empty" className="text-muted-foreground px-2.5 py-4 text-sm">
          見つかりませんでした
        </p>
      )}
      {groups.map((group) => (
        <Fragment key={group.label}>
          <div data-slot="aui_thread-list-group-label" className="text-muted-foreground px-2.5 pt-3 pb-1 text-xs font-medium">
            {group.label}
          </div>
          {group.threads.map((thread) => (
            <ThreadListItem key={thread.id} thread={thread} active={thread.id === activeId} />
          ))}
        </Fragment>
      ))}
      {query !== "" && <AiSearch state={ai.state} onRun={ai.run} activeId={activeId} titles={titles} />}
    </nav>
  );
};
