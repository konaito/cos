"use client";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { AiSearch } from "@/components/AiSearch";
import { AckMark } from "@/components/AckMark";
import { RunningRing } from "@/components/RunningRing";
import { cn } from "@/lib/utils";
import { Link } from "@/lib/router";
import { PlusIcon, SearchIcon, TriangleAlertIcon } from "lucide-react";
import type { AckRequest, AttentionKind } from "../../../../shared/attention.ts";
import { SEARCH_QUERY_LIMIT } from "../../../../shared/search.ts";
import { withReason } from "../../../../shared/reason.ts";
import { useAiSearch } from "../../../model/useAiSearch.ts";
import { groupThreads } from "../../../lib/threadGroups.ts";
import { holdsRow, showsDone, type AckProgress } from "../../../lib/ackProgress.ts";
import { useRowAck } from "../../../model/useRowAck.ts";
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
  attention?: { kind: AttentionKind; label: string; acks: AckRequest[] } | undefined;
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

const ThreadListItem: FC<{ thread: ThreadListEntry; active: boolean; progress: AckProgress | undefined; onAck: (acks: AckRequest[]) => void }> = ({ thread, active, progress, onAck }) => {
  const { attention } = thread;
  const state = showsDone(progress, attention?.acks ?? []) ? "done" : progress?.phase === "sending" ? "sending" : "mark";
  const marked = attention !== undefined || state !== "mark";
  return (
    <div data-thread-row={thread.id} className="group/row relative flex flex-col">
      <Link
        href={thread.href}
        title={thread.title}
        data-slot="aui_thread-list-item"
        data-conversation-link={thread.id}
        data-status={thread.status}
        data-active={active ? "true" : undefined}
        aria-current={active ? "page" : undefined}
        className="hover:bg-accent group-hover/row:bg-accent data-active:bg-sidebar-active data-active:hover:bg-sidebar-active data-active:group-hover/row:bg-sidebar-active flex h-8 items-center rounded-md px-2.5 text-sm transition-colors"
      >
        {thread.running && <RunningRing count={thread.runningBots} className="me-1.5" />}
        <span data-slot="aui_thread-list-item-title" className="min-w-0 flex-1 truncate">
          {thread.title}
        </span>
        {marked ? (
          <span aria-hidden className="ms-1.5 size-3.5 shrink-0" />
        ) : (
          thread.problem && <TriangleAlertIcon role="img" aria-label={thread.problem} className="ms-1.5 size-3.5 shrink-0 text-icon-waiting" />
        )}
      </Link>
      {marked && <AckMark attention={attention} title={thread.title} state={state} onAck={() => attention && onAck(attention.acks)} />}
      {progress?.phase === "failed" && attention && (
        <p role="alert" data-part="thread-ack-error" className="text-destructive px-2.5 pb-1 text-xs font-medium">
          保存できませんでした。もう一度押してください。
        </p>
      )}
    </div>
  );
};

export const ThreadList: FC<{
  threads: readonly ThreadListEntry[] | undefined;
  error: string | undefined;
  activeId: string | undefined;
  onAcked: () => void;
}> = ({ threads, error, activeId, onAcked }) => {
  const { progress, ack } = useRowAck(onAcked);
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const ai = useAiSearch(search.trim());
  const titles = useMemo(() => new Map((threads ?? []).map((thread) => [thread.id, thread.title])), [threads]);
  const groups = useMemo(
    () => groupThreads((threads ?? []).filter((thread) => thread.title.toLowerCase().includes(query)), new Date(), (thread) => holdsRow(progress.get(thread.id))),
    [threads, query, progress],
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
        <Fragment key={group.key}>
          <div data-slot="aui_thread-list-group-label" data-thread-group={group.key} className="text-muted-foreground px-2.5 pt-3 pb-1 text-xs font-medium">
            {group.label}
          </div>
          {group.threads.map((thread) => (
            <ThreadListItem key={thread.id} thread={thread} active={thread.id === activeId} progress={progress.get(thread.id)} onAck={(acks) => ack(thread.id, acks)} />
          ))}
        </Fragment>
      ))}
      {query !== "" && <AiSearch state={ai.state} onRun={ai.run} activeId={activeId} titles={titles} />}
    </nav>
  );
};
