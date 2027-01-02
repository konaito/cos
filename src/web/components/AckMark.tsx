import { CheckIcon } from "lucide-react";
import { AttentionMark } from "@/components/AttentionMark";
import type { AttentionKind } from "../../shared/attention.ts";

type AckMarkProps = {
  attention: { kind: AttentionKind; label: string } | undefined;
  title: string;
  state: "mark" | "sending" | "done";
  onAck: () => void;
};

// 一覧の行の右端の印。行のリンクの上に重ねて置き、押しても会話は開かない。
export function AckMark({ attention, title, state, onAck }: AckMarkProps) {
  return (
    <button
      type="button"
      data-part="thread-ack"
      data-ack-state={state}
      aria-label={`「${title}」を対応済みにする${attention ? `（${attention.label}）` : ""}`}
      aria-disabled={state === "mark" ? undefined : true}
      title={attention ? `対応済みにする（${attention.label}）` : "対応済み"}
      onClick={state === "mark" ? onAck : undefined}
      className="group/mark absolute end-[3px] top-0 flex h-8 w-7 items-center justify-center rounded-md"
    >
      {state === "done" ? (
        <CheckIcon aria-hidden data-ack-check="done" className="motion-safe:animate-ack-blink size-3.5 text-icon-success" />
      ) : (
        <>
          {state === "mark" && attention && <AttentionMark kind={attention.kind} label={attention.label} className="group-hover/mark:hidden group-focus-visible/mark:hidden" />}
          <CheckIcon aria-hidden data-ack-check="ready" className={state === "sending" ? "text-muted-foreground size-3.5" : "text-muted-foreground hidden size-3.5 group-hover/mark:block group-focus-visible/mark:block"} />
        </>
      )}
    </button>
  );
}
