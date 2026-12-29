"use client";

import { useId, type ComponentProps, type ReactNode } from "react";
import { CheckIcon, ChevronRightIcon, XIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { ScrollLine, type ScrollLineProps } from "../../ScrollLine";
import {
  CollapsibleRoot as Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./collapsible-root";
import {
  collapsePanel,
  field,
  mono,
  ShimmerLabel,
  SwapLabel,
} from "./surfaces";

export interface ToolCallProps
  extends Omit<ComponentProps<typeof Collapsible>, "children" | "open" | "onOpenChange" | "className"> {
  label: string;
  activeLabel: string;
  query: string;
  queryMore?: boolean;
  onQueryWant?: ScrollLineProps["onWant"];
  request: string;
  result: string;
  notice?: ReactNode;
  running: boolean;
  failed?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  className?: string;
}

export function ToolCall({
  label,
  activeLabel,
  query,
  queryMore,
  onQueryWant,
  request,
  result,
  notice,
  running,
  failed = false,
  open,
  onOpenChange,
  className,
  ...props
}: ToolCallProps) {
  const queryId = useId();
  return (
    <Collapsible
      data-slot="tool-call"
      open={open}
      onOpenChange={onOpenChange}
      className={cn("w-full", className)}
      {...props}
    >
      {/* 箱は横に動かせるので、開くボタンの外に置く。行のほかの所を押しても、前と同じく開閉する。 */}
      <div
        data-slot="tool-call-row"
        onClick={(event) => {
          if ((event.target as Element).closest("button") || window.getSelection()?.toString()) return;
          onOpenChange(!open);
        }}
        className="text-muted-foreground hover:text-foreground/90 flex w-full cursor-pointer items-center gap-2 py-1 text-[13.5px] transition-colors"
      >
        <CollapsibleTrigger
          aria-describedby={queryId}
          className="group/trigger focus-visible:ring-ring/50 flex shrink-0 items-center gap-2 rounded-md outline-none focus-visible:ring-1"
        >
          <ChevronRightIcon className="size-3.5 shrink-0 opacity-60 transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] group-data-open/trigger:rotate-90 group-data-panel-open/trigger:rotate-90 motion-reduce:transition-none" />
          <SwapLabel
            active={running ? 0 : 1}
            className="shrink-0 text-start whitespace-nowrap"
          >
            <ShimmerLabel
              active={running}
              className="relative inline-block leading-none"
            >
              {activeLabel}
            </ShimmerLabel>
            <>{label}</>
          </SwapLabel>
        </CollapsibleTrigger>
        <ScrollLine id={queryId} text={query} more={queryMore} onWant={onQueryWant} />
        <span className="ms-auto flex w-4 shrink-0 items-center justify-end">
          {running ? null : failed ? (
            <XIcon
              role="img"
              aria-label="失敗"
              className="size-3.5 text-red-500"
            />
          ) : (
            <CheckIcon className="size-3.5 text-emerald-500" />
          )}
        </span>
      </div>
      <CollapsibleContent className={cn(collapsePanel, "outline-none")}>
        <div className={cn(field, "mt-2 overflow-hidden rounded-2xl text-xs")}>
          {notice}
          <div className="px-3.5 pt-2.5 pb-2">
            <p className={cn(mono, "text-muted-foreground mb-1")}>渡した内容</p>
            <pre className="text-muted-foreground max-h-60 overflow-y-auto font-mono break-words whitespace-pre-wrap">
              {request}
            </pre>
          </div>
          <div className="bg-foreground/[0.06] mx-3.5 h-px" />
          <div className="px-3.5 pt-2 pb-2.5">
            <p className={cn(mono, "text-muted-foreground mb-1")}>結果</p>
            <pre className="text-foreground/90 max-h-80 overflow-y-auto font-mono break-words whitespace-pre-wrap">
              {result}
            </pre>
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
