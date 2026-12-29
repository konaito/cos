import { useCallback, useEffect, useRef, useState } from "react";
import type { SearchResponse } from "../../shared/search.ts";
import { api } from "../lib/api.ts";

export type AiSearchState = { query: string } & ({ phase: "loading" } | { phase: "answered"; response: SearchResponse } | { phase: "unreached" });

export function useAiSearch(query: string) {
  const [state, setState] = useState<AiSearchState>();
  const running = useRef<AbortController>(undefined);
  const asking = useRef<string>(undefined);

  useEffect(
    () => () => {
      running.current?.abort();
      asking.current = undefined;
      setState(undefined);
    },
    [query],
  );

  const run = useCallback(() => {
    if (query === "" || asking.current === query) return;
    running.current?.abort();
    const controller = new AbortController();
    running.current = controller;
    asking.current = query;
    setState({ query, phase: "loading" });
    const settle = (next: AiSearchState) => {
      if (controller.signal.aborted) return;
      asking.current = undefined;
      setState(next);
    };
    api.search(query, controller.signal).then(
      (response) => settle({ query, phase: "answered", response }),
      () => settle({ query, phase: "unreached" }),
    );
  }, [query]);

  return { state: state?.query === query ? state : undefined, run };
}
