import { useCallback, useEffect, useState } from "react";
import type { ToolDetail } from "../../shared/protocol.ts";
import { api } from "../lib/api.ts";
import { parseRoute, useLocation } from "../lib/router.tsx";
import type { ToolStep } from "../model/timeline.ts";

export type DetailState = "ready" | "loading" | "failed";
type Loaded = { settled: boolean; detail: ToolDetail };

// 会話の流れで省かれた中身を、カードを開いたときに読む。実行中に開いたカードは、終わったらもう一度読む。
export function useToolDetail(step: ToolStep, open: boolean): { detail: ToolDetail; state: DetailState; retry: () => void } {
  const route = parseRoute(useLocation().pathname);
  const conversationId = route.name === "conversation" ? route.id : undefined;
  const settled = step.output !== undefined;
  const [loaded, setLoaded] = useState<Loaded>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const usable = loaded !== undefined && loaded.settled === settled;
  const needed = open && step.omitted === true && !usable;

  useEffect(() => {
    if (!needed) return;
    setFailed(false);
    if (conversationId === undefined) {
      setFailed(true);
      return;
    }
    const abort = new AbortController();
    api.tool(conversationId, step.id, abort.signal).then(
      (detail) => {
        if (!abort.signal.aborted) setLoaded({ settled, detail });
      },
      () => {
        if (!abort.signal.aborted) setFailed(true);
      },
    );
    return () => abort.abort();
  }, [needed, conversationId, step.id, settled, attempt]);

  const retry = useCallback(() => setAttempt((count) => count + 1), []);
  const input = loaded?.detail.input ?? step.input;
  if (usable) return { detail: { input, output: settled ? (loaded.detail.output ?? step.output) : undefined }, state: "ready", retry };
  return { detail: { input, output: step.output }, state: needed ? (failed ? "failed" : "loading") : "ready", retry };
}
