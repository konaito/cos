import { useEffect, useState } from "react";
import { SUGGEST_MIN_LENGTH } from "../../shared/launcher.ts";
import { api } from "../lib/api.ts";
import type { Judged } from "./model.ts";

// 入力が止まってから、モデルに1回だけたずねる。
const PAUSE_MS = 700;

export function useSuggest(input: string, composing: boolean) {
  const text = input.trim();
  const [judged, setJudged] = useState<Judged>();
  const [asking, setAsking] = useState(false);

  useEffect(() => {
    if (text === "") setJudged(undefined);
    if (composing || text.length < SUGGEST_MIN_LENGTH) return;
    const controller = new AbortController();
    const settle = (next?: Judged) => {
      if (controller.signal.aborted) return;
      setAsking(false);
      if (next) setJudged(next);
    };
    const timer = setTimeout(() => {
      setAsking(true);
      api.suggest(text, controller.signal).then(
        (response) => settle(response.status === "ok" ? { text, best: response.best, near: response.near } : undefined),
        () => settle(),
      );
    }, PAUSE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
      setAsking(false);
    };
  }, [text, composing]);

  return { judged, asking };
}
