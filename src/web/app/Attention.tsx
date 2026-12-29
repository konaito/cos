import { InboxIcon, LoaderCircleIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { ATTENTION_NAME, AttentionMark } from "@/components/AttentionMark";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { ATTENTION_KINDS, isFresh, type AttentionItem, type AttentionKind, type AttentionState } from "../../shared/attention.ts";
import type { ServerState } from "../../shared/protocol.ts";
import { LimitBanner } from "../chat/LimitBanner.tsx";
import { Notice } from "../components/Notice.tsx";
import { api } from "../lib/api.ts";
import { formatWhen } from "../lib/format.ts";
import { Link, paths } from "../lib/router.tsx";
import type { Resource } from "../lib/useResource.ts";

// 見出しには、対応待ちの数と、全部の会話で動いている bot の数を出す。対応待ちは、どの幅でも種類ごとに決まった枠を持ち、
// この24時間に増えた分がある種類には点を打つ。中身は開いて見る。
export function AttentionButton({ attention, limit }: { attention: Resource<AttentionState>; limit: ServerState["limit"] }) {
  const [open, setOpen] = useState(false);
  const { data, reason, refresh } = attention;
  // 読めなかったときは、前の数を出したまま「?」を付ける。0件には見せない。
  const unsure = reason !== undefined;
  const items = data?.items ?? [];
  const top = items[0]?.kind;
  const running = data?.running;
  const counts = ATTENTION_KINDS.map((kind) => [kind, items.filter((item) => item.kind === kind).length] as const).filter(([, count]) => count > 0);
  const bots = running?.bots ?? 0;
  const fresh = items.filter((item) => isFresh(item));
  const label = [
    unsure ? "対応待ちを確かめられません" : data ? `対応待ち${items.length}件` : "対応待ちを読み込み中",
    ...counts.map(([kind, count]) => `${ATTENTION_NAME[kind]}${count}件`),
    fresh.length > 0 ? `この24時間に${fresh.length}件` : "",
    bots > 0 ? `全体で${bots}体のbotが実行中` : "",
  ]
    .filter(Boolean)
    .join("。");

  return (
    <>
      <Button
        variant="outline"
        data-testid="attention-button"
        data-count={data ? items.length : ""}
        data-top={top ?? ""}
        data-running-bots={bots}
        data-unsure={String(unsure)}
        aria-label={label}
        title={label}
        onClick={() => {
          setOpen(true);
          refresh();
        }}
        className={cn("rounded-full max-sm:gap-1 max-sm:px-1.5 max-sm:text-xs", items.length > 0 && "border-current font-semibold")}
      >
        {!top && <InboxIcon aria-hidden className="text-muted-foreground" />}
        {counts.map(([kind, count]) => (
          <span key={kind} aria-hidden data-attention-count={kind} className="flex items-center gap-0.5 tabular-nums sm:gap-1">
            <span className="relative">
              <AttentionMark kind={kind} className="size-4" />
              {fresh.some((item) => item.kind === kind) && <span data-part="attention-new" className="bg-foreground border-background absolute -top-1 -right-1 size-2 rounded-full border" />}
            </span>
            {count}
          </span>
        ))}
        {unsure && <span aria-hidden>?</span>}
        {bots > 0 && (
          <span aria-hidden className="text-muted-foreground flex items-center gap-1 border-s ps-2 font-normal max-sm:gap-0.5 max-sm:ps-1 tabular-nums">
            <LoaderCircleIcon className="size-3.5 animate-spin motion-reduce:animate-none" />
            {bots}
          </span>
        )}
      </Button>
      <Sheet open={open} onOpenChange={setOpen}>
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
            {data && items.length === 0 && !unsure && (
              <p data-part="attention-empty" className="text-muted-foreground py-4 text-sm">
                対応待ちはありません。
              </p>
            )}
            {fresh.length > 0 && (
              <Group name="new" title="この24時間の分" count={fresh.length}>
                {fresh.map((item) => (
                  <Row key={item.key} item={item} showKind onNavigate={() => setOpen(false)} onAcked={refresh} />
                ))}
              </Group>
            )}
            {ATTENTION_KINDS.map((kind) => {
              const group = items.filter((item) => item.kind === kind && !fresh.includes(item));
              if (group.length === 0) return null;
              return (
                <Group key={kind} name={kind} mark={kind} title={ATTENTION_NAME[kind]} count={group.length}>
                  {group.map((item) => (
                    <Row key={item.key} item={item} onNavigate={() => setOpen(false)} onAcked={refresh} />
                  ))}
                </Group>
              );
            })}
          </div>
        </SheetContent>
      </Sheet>
    </>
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
