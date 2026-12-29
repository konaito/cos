import { CheckIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { AttentionItem, AttentionState } from "../../shared/attention.ts";
import { api } from "../lib/api.ts";
import type { Resource } from "../lib/useResource.ts";
import { ackableIn } from "./attentionSummary.ts";

type AckHereProps = { attention: Pick<Resource<AttentionState>, "data" | "refresh">; conversationId: string | undefined };

// 見出しから、開いている会話の対応待ちをまとめて対応済みにする。対象が無ければ出さない。
export function AckHere({ attention, conversationId }: AckHereProps) {
  const items = ackableIn(attention.data?.items ?? [], conversationId);
  // 失敗の表示は、別の会話に持ち越さない。
  return items.length > 0 ? <AckHereButton key={conversationId} items={items} onAcked={attention.refresh} /> : null;
}

function AckHereButton({ items, onAcked }: { items: AttentionItem[]; onAcked: () => void }) {
  const [failed, setFailed] = useState(false);
  const label = `この会話の対応待ち${items.length}件を対応済みにする（⌘D）`;
  const ack = async () => {
    setFailed(false);
    const results = await Promise.allSettled(items.map((item) => api.ack({ key: item.key, fingerprint: item.fingerprint })));
    setFailed(results.some((result) => result.status === "rejected"));
    onAcked();
  };
  return (
    <>
      <Button variant="outline" data-testid="attention-ack-here" data-count={items.length} aria-label={label} title={label} onClick={ack} className="rounded-full max-lg:w-8 max-lg:px-0 max-sm:w-7">
        <CheckIcon aria-hidden />
        <span className="max-lg:hidden">対応済みにする</span>
      </Button>
      {failed && (
        <p role="alert" data-part="attention-ack-here-error" className="bg-card text-destructive absolute top-full right-2 z-20 mt-1 rounded-lg border px-3 py-2 text-xs shadow-sm">
          保存できませんでした。もう一度押してください。
        </p>
      )}
    </>
  );
}
