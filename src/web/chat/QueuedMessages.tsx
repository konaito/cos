import { ComposerPrimitive, QueueItemPrimitive, useAuiState } from "@assistant-ui/react";
import { PencilIcon, XIcon } from "lucide-react";
import { createContext, useContext } from "react";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { cn } from "@/lib/utils";

export type QueueActions = {
  leaving: ReadonlySet<string>;
  edit: (messageId: string) => void;
  // サーバーの記録がまだ届いていない行。
  sending: ReadonlySet<string>;
  // この画面が送った画像の手元の控え。
  previews: ReadonlyMap<string, readonly string[]>;
};

export const QueueActionsContext = createContext<QueueActions>({ leaving: new Set(), edit: () => undefined, sending: new Set(), previews: new Map() });

function QueuedMessage() {
  const messageId = useAuiState((s) => s.queueItem.id);
  const { leaving, edit, sending, previews } = useContext(QueueActionsContext);
  const busy = leaving.has(messageId);
  const unsent = sending.has(messageId);
  const images = previews.get(messageId);
  return (
    <div data-queued-message={messageId} data-sending={unsent || undefined} className="flex items-start gap-2 px-2.5 py-1 text-sm">
      <span className="text-muted-foreground shrink-0">{unsent ? "送信中" : "待ち"}</span>
      <QueueItemPrimitive.Text className={cn("line-clamp-2 min-w-0 flex-1 break-words whitespace-pre-wrap", unsent && "opacity-70")} />
      {images && (
        <span data-part="queued-images" className={cn("flex shrink-0 gap-1", unsent && "opacity-70")}>
          {images.map((src, index) => (
            <img key={index} src={src} alt={`添えた画像${index + 1}`} className="size-8 rounded border object-cover" />
          ))}
        </span>
      )}
      <TooltipIconButton tooltip="入力欄に戻す" side="top" type="button" disabled={busy} onClick={() => edit(messageId)} data-testid="edit-queued">
        <PencilIcon />
      </TooltipIconButton>
      <QueueItemPrimitive.Remove asChild>
        <TooltipIconButton tooltip="取り消す" side="top" type="button" disabled={busy} data-testid="cancel-queued">
          <XIcon />
        </TooltipIconButton>
      </QueueItemPrimitive.Remove>
    </div>
  );
}

const renderItem = () => <QueuedMessage />;

export function QueuedMessages() {
  return (
    // relative が無いと、行のボタンの sr-only（position: absolute）がこの送る枠を抜けて、会話欄の送れる範囲を伸ばす。
    <div data-part="queued-messages" className="relative flex max-h-40 flex-col overflow-y-auto empty:hidden">
      <ComposerPrimitive.Queue>{renderItem}</ComposerPrimitive.Queue>
    </div>
  );
}
