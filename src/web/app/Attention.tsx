import { InboxIcon, LoaderCircleIcon } from "lucide-react";
import { useState } from "react";
import { AttentionMark } from "@/components/AttentionMark";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { AttentionState } from "../../shared/attention.ts";
import type { ServerState } from "../../shared/protocol.ts";
import type { Resource } from "../lib/useResource.ts";
import { AttentionPanel } from "./AttentionPanel.tsx";
import { summarizeAttention } from "./attentionSummary.ts";

// 見出しには、対応待ちの数と、全部の会話で動いている bot の数を出す。対応待ちは、どの幅でも種類ごとに決まった枠を持ち、
// この24時間に増えた分がある種類には点を打つ。中身は開いて見る。
export function AttentionButton({ attention, limit }: { attention: Resource<AttentionState>; limit: ServerState["limit"] }) {
  const [open, setOpen] = useState(false);
  const { refresh } = attention;
  const summary = summarizeAttention(attention);
  const { loaded, unsure, items, counts, fresh, running, label } = summary;
  const top = items[0]?.kind;
  const bots = running?.bots ?? 0;

  return (
    <>
      <Button
        variant="outline"
        data-testid="attention-button"
        data-count={loaded ? items.length : ""}
        data-top={top ?? ""}
        data-running-bots={bots}
        data-unsure={String(unsure)}
        aria-label={label}
        title={label}
        onClick={() => {
          setOpen(true);
          refresh();
        }}
        className={cn("rounded-full max-sm:gap-1 max-sm:px-1.5 max-sm:text-xs", items.length > 0 && "border-current font-semibold")}
      >
        {!top && <InboxIcon aria-hidden className="text-muted-foreground" />}
        {counts.map(([kind, count]) => (
          <span key={kind} aria-hidden data-attention-count={kind} className="flex items-center gap-0.5 tabular-nums sm:gap-1">
            <span className="relative">
              <AttentionMark kind={kind} className="size-4" />
              {fresh.some((item) => item.kind === kind) && <span data-part="attention-new" className="bg-foreground border-background absolute -top-1 -right-1 size-2 rounded-full border" />}
            </span>
            {count}
          </span>
        ))}
        {unsure && <span aria-hidden>?</span>}
        {bots > 0 && (
          <span aria-hidden className="text-muted-foreground flex items-center gap-1 border-s ps-2 font-normal max-sm:gap-0.5 max-sm:ps-1 tabular-nums">
            <LoaderCircleIcon className="size-3.5 animate-spin motion-reduce:animate-none" />
            {bots}
          </span>
        )}
      </Button>
      <AttentionPanel summary={summary} limit={limit} open={open} onOpenChange={setOpen} onAcked={refresh} />
    </>
  );
}
