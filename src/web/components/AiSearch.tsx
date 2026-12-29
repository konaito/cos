import { Button } from "@/components/ui/button";
import { Link, paths } from "@/lib/router";
import { SparklesIcon } from "lucide-react";
import { useEffect, useRef, type FC } from "react";
import type { AiSearchState } from "../model/useAiSearch.ts";

const Note: FC<{ children: string }> = ({ children }) => <p className="text-muted-foreground px-2.5 py-1 text-xs">{children}</p>;

export const AiSearch: FC<{ state: AiSearchState | undefined; onRun: () => void; activeId: string | undefined; titles: ReadonlyMap<string, string> }> = ({ state, onRun, activeId, titles }) => {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (state) root.current?.scrollIntoView({ block: "nearest" });
  }, [state]);
  const response = state?.phase === "answered" ? state.response : undefined;
  const status = state?.phase === "answered" ? state.response.status : (state?.phase ?? "idle");
  const hits = response?.status === "ok" ? response.hits.filter((hit) => titles.has(hit.id)) : [];

  return (
    <div ref={root} data-slot="aui_thread-list-ai" data-state={status} className="flex flex-col gap-0.5 pt-2">
      <Button variant="ghost" data-testid="ai-search" disabled={state?.phase === "loading"} onClick={onRun} className="h-8 w-full justify-start gap-2 rounded-md px-2.5 text-sm font-normal">
        <SparklesIcon className="size-4 shrink-0" />
        AI で探す（Enter）
      </Button>
      <div role="status">
        {state?.phase === "loading" && <Note>AI が探しています…（1分ほどかかることがあります）</Note>}
        {state?.phase === "unreached" && <Note>サーバーから結果を受け取れませんでした</Note>}
        {response && response.status !== "ok" && <Note>{response.message}</Note>}
        {response?.status === "ok" && hits.length === 0 && <Note>AI でも見つかりませんでした</Note>}
        {response?.status === "ok" && response.searched < response.total && <Note>{`最新の${response.searched}件の会話から探しました`}</Note>}
      </div>
      {hits.length > 0 && <div className="text-muted-foreground px-2.5 py-1 text-xs font-medium">AI の候補</div>}
      {hits.map((hit) => (
        <Link
          key={hit.id}
          href={paths.conversation(hit.id)}
          data-slot="aui_thread-list-ai-item"
          data-ai-result={hit.id}
          aria-current={hit.id === activeId ? "page" : undefined}
          data-active={hit.id === activeId ? "true" : undefined}
          className="hover:bg-accent data-active:bg-sidebar-active data-active:hover:bg-sidebar-active flex flex-col rounded-md px-2.5 py-1.5"
        >
          <span className="truncate text-sm">{titles.get(hit.id)}</span>
          {hit.reason && <span className="text-muted-foreground line-clamp-2 text-xs">{hit.reason}</span>}
        </Link>
      ))}
    </div>
  );
};
