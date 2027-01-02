import { useCallback, useMemo, useRef, useState } from "react";
import { withReason } from "../../shared/reason.ts";
import { api } from "../lib/api.ts";
import { reasonText } from "../lib/format.ts";
import type { RunItem } from "../model/timeline.ts";
import type { RetryValue } from "./retryContext.ts";
import type { ChatScreen } from "./useChatScreen.ts";

export function useRetry(target: RunItem | undefined, disabled: boolean, { conversationId, showProblem }: ChatScreen): RetryValue {
  // 受け付けられた後も、次の返事が届くまで押せないままにする。state は描き直すまで変わらないので、ref でも持つ。
  const asked = useRef<number>(undefined);
  const [pending, setPending] = useState<number>();
  const seq = target?.retrySeq;
  const retry = useCallback(() => {
    const id = conversationId.current;
    if (id === undefined || seq === undefined || asked.current === seq) return;
    asked.current = seq;
    setPending(seq);
    showProblem(undefined);
    api.retry(id, seq).catch((reason: unknown) => {
      asked.current = undefined;
      setPending(undefined);
      showProblem(withReason("やり直せませんでした", reasonText(reason)));
    });
  }, [conversationId, seq, showProblem]);
  return useMemo(() => ({ runId: target?.id, pending: seq !== undefined && pending === seq, disabled, retry }), [target?.id, seq, pending, disabled, retry]);
}
