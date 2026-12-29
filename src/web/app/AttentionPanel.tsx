import { useState, type ReactNode } from "react";
import { ATTENTION_NAME, AttentionMark } from "@/components/AttentionMark";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { AttentionItem, AttentionKind } from "../../shared/attention.ts";
import type { ServerState } from "../../shared/protocol.ts";
import { LimitBanner } from "../chat/LimitBanner.tsx";
import { Notice } from "../components/Notice.tsx";
import { api } from "../lib/api.ts";
import { formatWhen } from "../lib/format.ts";
import { Link, paths } from "../lib/router.tsx";
import type { AttentionSummary } from "./attentionSummary.ts";

type AttentionPanelProps = {
  summary: AttentionSummary;
  limit: ServerState["limit"];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAcked: () => void;
};

export function AttentionPanel({ summary, limit, open, onOpenChange, onAcked }: AttentionPanelProps) {
  const { loaded, unsure, items, fresh, older, running } = summary;
  const close = () => onOpenChange(false);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent data-part="attention-panel" className="w-full! gap-0 sm:max-w-md!">
        <SheetHeader className="border-b">
          <SheetTitle>対応待ち</SheetTitle>
          <SheetDescription data-part="attention-summary">
            {running ? `全体で、botが${running.bots}体実行中${running.waiting > 0 ? `（うち空き待ち${running.waiting}体）` : ""}、CoSが返事中の会話が${running.replies}件` : "読み込み中"}
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          <div className="flex flex-col gap-3 empty:hidden">
            <LimitBanner serverLimit={limit} />
            {unsure && <Notice tone="error" role="alert" data-part="attention-unsure" title="いまの状態を確かめられません。下は最後に読めた内容です。" />}
          </div>
          {loaded && items.length === 0 && !unsure && (
            <p data-part="attention-empty" className="text-muted-foreground py-4 text-sm">
              対応待ちはありません。
            </p>
          )}
          {fresh.length > 0 && (
            <Group name="new" title="この24時間の分" count={fresh.length}>
              {fresh.map((item) => (
                <Row key={item.key} item={item} showKind onNavigate={close} onAcked={onAcked} />
              ))}
            </Group>
          )}
          {older.map(({ kind, items: group }) => (
            <Group key={kind} name={kind} mark={kind} title={ATTENTION_NAME[kind]} count={group.length}>
              {group.map((item) => (
                <Row key={item.key} item={item} onNavigate={close} onAcked={onAcked} />
              ))}
            </Group>
          ))}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function Group({ name, mark, title, count, children }: { name: string; mark?: AttentionKind; title: string; count: number; children: ReactNode }) {
  return (
    <section data-attention-group={name} className="mt-3 first:mt-0">
      <h3 className="flex items-center gap-1.5 py-1 text-xs font-semibold">
        {mark && <AttentionMark kind={mark} />}
        {title}
        <span className="text-muted-foreground tabular-nums">{count}</span>
      </h3>
      <ul className="flex flex-col gap-2">{children}</ul>
    </section>
  );
}

// 未読は、会話の末尾を見ると消える。ほかは仕事が残っている印なので、片付くか、ここのボタンで消す。
function Row({ item, showKind, onNavigate, onAcked }: { item: AttentionItem; showKind?: boolean; onNavigate: () => void; onAcked: () => void }) {
  const [failed, setFailed] = useState(false);
  const ack = () => {
    setFailed(false);
    api.ack({ key: item.key, fingerprint: item.fingerprint }).then(onAcked, () => setFailed(true));
  };
  return (
    <li data-attention-item={item.key} data-attention-kind={item.kind} data-check={item.check ?? ""} className="bg-card flex flex-col gap-1.5 rounded-lg border p-3 text-sm">
      <Link href={paths.conversation(item.conversationId, item.jobId)} onClick={onNavigate} className="truncate font-medium underline-offset-2 hover:underline">
        {item.conversationTitle}
      </Link>
      {showKind && (
        <p className="flex items-center gap-1.5 text-xs">
          <AttentionMark kind={item.kind} />
          {ATTENTION_NAME[item.kind]}
        </p>
      )}
      <p className="text-muted-foreground line-clamp-3 break-words">{item.text}</p>
      <div className="flex items-center gap-3 text-xs">
        <time dateTime={item.since} className="text-muted-foreground">
          {item.since && formatWhen(item.since)}
        </time>
        {item.url && (
          <a href={item.url} target="_blank" rel="noreferrer" data-part="attention-link" className="underline underline-offset-2">
            PR を開く
          </a>
        )}
        {item.kind !== "review" && (
          <Button variant="outline" size="sm" data-testid="attention-ack" className="ms-auto" onClick={ack}>
            対応済みにする
          </Button>
        )}
      </div>
      {failed && (
        <p role="alert" data-part="attention-ack-error" className="text-destructive text-xs">
          保存できませんでした。もう一度押してください。
        </p>
      )}
    </li>
  );
}
