import { TriangleAlertIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";

const TONE = {
  neutral: "border-border bg-muted [&>svg]:text-muted-foreground",
  warning: "border-warning bg-warning-muted [&>svg]:text-warning",
  error: "border-destructive bg-destructive-muted [&>svg]:text-destructive",
} as const;

export type NoticeTone = keyof typeof TONE;

export function Notice({ tone, title, children, className, ...props }: Omit<ComponentProps<"div">, "title"> & { tone: NoticeTone; title: ReactNode }) {
  return (
    <div className={cn("flex items-start gap-3 rounded-md border p-3 text-sm", TONE[tone], className)} {...props}>
      <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="font-semibold">{title}</p>
        {children}
      </div>
    </div>
  );
}
