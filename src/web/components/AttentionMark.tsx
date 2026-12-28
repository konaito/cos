import { CircleCheckIcon, CircleXIcon, GitBranchIcon, GitPullRequestIcon, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import type { AttentionKind } from "../../shared/attention.ts";

// 色だけに頼らず、形でも分かるようにする。
export const ATTENTION_LOOK: Record<AttentionKind, { Icon: LucideIcon; color: string }> = {
  failed: { Icon: CircleXIcon, color: "text-red-600 dark:text-red-400" },
  unshipped: { Icon: GitBranchIcon, color: "text-amber-700 dark:text-amber-400" },
  pr: { Icon: GitPullRequestIcon, color: "text-amber-700 dark:text-amber-400" },
  review: { Icon: CircleCheckIcon, color: "text-blue-600 dark:text-blue-400" },
};

export function AttentionMark({ kind, label, className }: { kind: AttentionKind; label?: string; className?: string }) {
  const { Icon, color } = ATTENTION_LOOK[kind];
  return (
    <Icon
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
      data-attention-mark={kind}
      className={cn("size-3.5 shrink-0", color, className)}
    />
  );
}
