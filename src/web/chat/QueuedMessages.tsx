import { ComposerPrimitive, QueueItemPrimitive, useAuiState } from "@assistant-ui/react";
import { PencilIcon, XIcon } from "lucide-react";
import { createContext, useContext } from "react";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";

export type QueueActions = { leaving: ReadonlySet<string>; edit: (messageId: string) => void };

export const QueueActionsContext = createContext<QueueActions>({ leaving: new Set(), edit: () => undefined });

function QueuedMessage() {
  const messageId = useAuiState((s) => s.queueItem.id);
  const { leaving, edit } = useContext(QueueActionsContext);
  const busy = leaving.has(messageId);
  return (
    <div data-queued-message={messageId} className="flex items-start gap-2 px-2.5 py-1 text-sm">
      <span className="text-muted-foreground shrink-0">待ち</span>
      <QueueItemPrimitive.Text className="line-clamp-2 min-w-0 flex-1 break-words whitespace-pre-wrap" />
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
    <div data-part="queued-messages" className="flex max-h-40 flex-col overflow-y-auto empty:hidden">
      <ComposerPrimitive.Queue>{renderItem}</ComposerPrimitive.Queue>
    </div>
  );
}
