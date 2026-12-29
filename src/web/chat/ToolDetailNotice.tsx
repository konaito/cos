import { Button } from "@/components/ui/button";
import type { DetailState } from "./useToolDetail.ts";

export function ToolDetailNotice({ state, onRetry }: { state: DetailState; onRetry: () => void }) {
  if (state === "ready") return null;
  if (state === "loading") {
    return (
      <p role="status" data-part="tool-detail-loading" className="text-muted-foreground px-3.5 pt-2.5">
        全文を読み込んでいます
      </p>
    );
  }
  return (
    <div role="alert" data-part="tool-detail-failed" className="text-destructive font-medium flex items-center gap-3 px-3.5 pt-2.5">
      <p>全文を読み込めませんでした。長い部分を省略して表示しています。</p>
      <Button type="button" variant="outline" size="sm" className="text-foreground" data-testid="retry-tool-detail" onClick={onRetry}>
        もう一度読み込む
      </Button>
    </div>
  );
}
