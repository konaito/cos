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
  eyebrow,
  detail,
  nested = false,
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
  eyebrow: ReactNode;
  detail?: ReactNode | undefined;
  nested?: boolean | undefined;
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
        "bg-background flex w-full max-w-sm flex-col overflow-hidden rounded-xl",
        nested && "rounded-none border-y-0 border-r-0 border-l-2",
        className,
      )}
      {...props}
    >
      <div data-slot="task-card-header" className="group/header bg-muted grid grid-cols-[minmax(0,1fr)]">
        <button
          type="button"
          aria-expanded={hasTranscript ? isOpen : undefined}
          disabled={!hasTranscript || inert}
          onClick={toggle}
          className={cn(
            "hover:enabled:bg-accent col-start-1 row-start-1 flex min-w-0 flex-col gap-1 px-3.5 py-2.5 text-start transition-colors disabled:cursor-default",
            nested && "px-2.5",
          )}
        >
          <span
            className={cn(
              "text-muted-foreground flex min-h-6 min-w-0 items-center gap-2 text-xs",
              isRenderable(headerAction) && "pe-14 group-has-[div>button:disabled]/header:pe-24",
            )}
          >
            <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
              <TaskStateIcon state={state} />
              <span className="sr-only">{STATE_LABEL[state]}</span>
              <span className="border-border bg-background text-foreground min-w-0 max-w-full break-words rounded-sm border px-1.5 font-medium">{eyebrow}</span>
              {meta !== undefined && <span className="text-foreground shrink-0 font-medium">{meta}</span>}
              {elapsed !== undefined && <span className={cn(mono, "shrink-0 tabular-nums")}>{elapsed}</span>}
            </span>
            {hasTranscript && (
              <ChevronRightIcon
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0 transition-transform duration-200 motion-reduce:transition-none",
                  isOpen && "rotate-90",
                )}
              />
            )}
          </span>
          {isRenderable(label) && <span className="text-foreground block text-base leading-snug font-semibold break-words">{label}</span>}
          {isRenderable(detail) && detail}
        </button>
        {isRenderable(headerAction) && (
          <div className="col-start-1 row-start-1 self-start justify-self-end pe-2 pt-2.5">{headerAction}</div>
        )}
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
          className={cn("border-border flex flex-col gap-2 border-t px-3.5 py-2.5", nested && "ps-2.5 pe-0")}
        >
          {children}
        </div>
      )}
      {isRenderable(result) && (
        <div
          data-slot="task-card-result"
          className={cn("border-border text-muted-foreground border-t px-3.5 py-2 text-xs leading-relaxed", nested && "ps-2.5 pe-0")}
        >
          {result}
        </div>
      )}
    </div>
  );
}
