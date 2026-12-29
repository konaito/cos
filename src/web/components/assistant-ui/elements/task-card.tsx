"use client";

import { Children, type ComponentProps, type ReactNode, useState } from "react";
import {
  Ban,
  CheckIcon,
  ChevronRightIcon,
  Loader2Icon,
  XIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { mono, paper } from "./surfaces";

export type TaskCardState =
  | "working"
  | "waiting"
  | "done"
  | "failed"
  | "cancelled";

const STATE_LABEL: Record<TaskCardState, string> = {
  working: "実行中",
  waiting: "待機中",
  done: "完了",
  failed: "失敗",
  cancelled: "中断",
};

const isRenderable = (node: ReactNode) =>
  node !== undefined && node !== null && node !== false && node !== true;

export function TaskStateIcon({
  state,
  className,
}: {
  state: TaskCardState;
  className?: string;
}) {
  if (state === "done") {
    return (
      <CheckIcon
        aria-hidden
        className={cn("size-3.5 shrink-0 text-icon-success", className)}
      />
    );
  }
  if (state === "failed") {
    return (
      <XIcon
        aria-hidden
        className={cn("text-icon-failed size-3.5 shrink-0", className)}
      />
    );
  }
  if (state === "cancelled") {
    return (
      <Ban
        aria-hidden
        className={cn("text-muted-foreground size-3.5 shrink-0", className)}
      />
    );
  }
  if (state === "working") {
    return (
      <Loader2Icon
        aria-hidden
        className={cn(
          "text-muted-foreground size-3.5 shrink-0 animate-spin motion-reduce:animate-none",
          className,
        )}
      />
    );
  }
  return (
    <span
      aria-hidden
      className={cn(
        "border-muted-foreground m-1 size-1.5 shrink-0 rounded-full border",
        className,
      )}
    />
  );
}

export function TaskCard({
  label,
  meta,
  state,
  elapsed,
  headerAction,
  actions,
  result,
  open,
  onOpenChange,
  children,
  className,
  ...props
}: Omit<
  ComponentProps<"div">,
  "children" | "label" | "state" | "result" | "open" | "onOpenChange"
> & {
  label: ReactNode;
  meta?: string | undefined;
  state: TaskCardState;
  elapsed?: string | undefined;
  headerAction?: ReactNode | undefined;
  actions?: ReactNode | undefined;
  result?: ReactNode | undefined;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  children?: ReactNode | undefined;
}) {
  const hasTranscript = Children.toArray(children).length > 0;
  const inert = open !== undefined && onOpenChange === undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isOpen = open ?? uncontrolledOpen;
  const toggle = () => {
    const next = !isOpen;
    if (open === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  return (
    <div
      data-slot="task-card"
      data-state={state}
      className={cn(
        paper,
        "flex w-full max-w-sm flex-col overflow-hidden rounded-xl",
        className,
      )}
      {...props}
    >
      <div data-slot="task-card-header" className="flex items-center">
        <button
          type="button"
          aria-expanded={hasTranscript ? isOpen : undefined}
          disabled={!hasTranscript || inert}
          onClick={toggle}
          className="hover:enabled:bg-accent flex min-w-0 flex-1 items-center gap-2.5 px-3.5 py-2.5 text-start transition-colors disabled:cursor-default"
        >
          <TaskStateIcon state={state} />
          <span className="sr-only">{STATE_LABEL[state]}</span>
          <span className="min-w-0 flex-1 truncate text-sm">{label}</span>
          {meta !== undefined && (
            <span
              className={cn(
                mono,
                "text-muted-foreground max-w-24 shrink-0 truncate",
              )}
            >
              {meta}
            </span>
          )}
          {elapsed !== undefined && (
            <span
              className={cn(mono, "text-muted-foreground shrink-0 tabular-nums")}
            >
              {elapsed}
            </span>
          )}
          {hasTranscript && (
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "text-muted-foreground size-3 shrink-0 transition-transform duration-200 motion-reduce:transition-none",
                isOpen && "rotate-90",
              )}
            />
          )}
        </button>
        {isRenderable(headerAction) && <div className="shrink-0 pe-2">{headerAction}</div>}
      </div>
      {isRenderable(actions) && (
        <div
          data-slot="task-card-actions"
          className="border-border border-t px-3.5 py-2.5"
        >
          {actions}
        </div>
      )}
      {hasTranscript && isOpen && (
        <div
          data-slot="task-card-transcript"
          className="border-border flex flex-col gap-2 border-t px-3.5 py-2.5"
        >
          {children}
        </div>
      )}
      {isRenderable(result) && (
        <div
          data-slot="task-card-result"
          className="border-border text-muted-foreground border-t px-3.5 py-2 text-xs leading-relaxed"
        >
          {result}
        </div>
      )}
    </div>
  );
}
