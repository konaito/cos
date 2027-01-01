import { Popover } from "@base-ui/react/popover";
import { CircleArrowUpIcon, InfoIcon, TriangleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useSidebar } from "@/components/ui/sidebar";
import { cn } from "@/lib/utils";
import type { UpdateState } from "../../shared/protocol.ts";
import { Notice } from "../components/Notice.tsx";
import type { ConnectionProblem } from "../lib/api.ts";
import { ScreenNotice } from "./ScreenNotice.tsx";
import type { ScreenUpdate } from "./useScreenUpdate.ts";

// 反映した版を出しておく長さ。
const APPLIED_SHOWN_MS = 24 * 3_600_000;

const CONNECTION = {
  unreachable: {
    label: "接続できません",
    text: "サーバーにつながりません。Macのスリープか、サーバーの停止が考えられます。復旧すると自動で再接続し、会話の続きを読み込みます。",
  },
} as const;

const PROBLEM = {
  needs_owner: { label: "更新の許可待ち", title: "新しいバージョンは、確認して許可するまで反映しません。" },
  failed: { label: "反映できず", title: "新しいバージョンが動作確認に通らないので、反映していません。" },
  rolled_back: { label: "更新を戻した", title: "新しいバージョンが起動できず、元のバージョンに戻しました。" },
  skipped: { label: "更新を見送り", title: "自動の更新を見送っています。" },
} as const;

// 対応が要る物（error、warning）は、知らせるだけの物と濃淡、文字の太さ、印で見分ける。
const TONE = {
  quiet: { icon: InfoIcon, chip: "border-border text-muted-foreground" },
  done: { icon: CircleArrowUpIcon, chip: "border-border text-muted-foreground" },
  warning: { icon: TriangleAlertIcon, chip: "border-border bg-warning-muted font-medium [&>svg]:text-icon-waiting" },
  error: { icon: TriangleAlertIcon, chip: "border-border-strong bg-destructive-muted font-medium [&>svg]:text-icon-failed" },
} as const;

type Item = { key: string; tone: keyof typeof TONE; label: string; detail: ReactNode };

// 急ぐ順に並べる。見出しの横には先頭の1つの短い名前を出し、押すと全部の文が読める。
// update を返さない古いサーバーでは、更新の分は何も出さない。
function itemsOf(update: UpdateState | undefined, connection: ConnectionProblem | undefined, screen: ScreenUpdate | undefined): Item[] {
  const items: Item[] = [];
  if (connection) {
    const { label, text } = CONNECTION[connection];
    items.push({ key: connection, tone: "error", label, detail: <Notice tone="error" title={text} /> });
  }
  const { holding, phase, reason, command, applied } = update ?? { holding: false };
  if (phase === "needs_owner" || phase === "failed" || phase === "rolled_back" || phase === "skipped") {
    const { label, title } = PROBLEM[phase];
    items.push({
      key: phase,
      tone: "warning",
      label,
      detail: (
        <Notice tone="warning" title={title}>
          {reason && <p className="break-words">{reason}</p>}
          {command && (
            <>
              <p>反映するときは、サーバーのMacのターミナルで次を実行します。</p>
              <code className="break-all select-all font-mono text-xs">{command}</code>
            </>
          )}
        </Notice>
      ),
    });
  }
  if (screen) items.push({ key: "screen", tone: "done", label: "画面の更新あり", detail: <ScreenNotice screen={screen} /> });
  const note = (key: string, tone: "quiet" | "done", label: string, text: string) => items.push({ key, tone, label, detail: <p>{text}</p> });
  if (holding) note("holding", "quiet", "依頼を保留中", "更新のため、新しい依頼の開始を保留しています。送った内容は消えず、更新の後に自動で始まります。");
  else if (phase === "waiting") note("waiting", "quiet", "更新待ち", "新しいバージョンがあります。実行中の処理の終了を待って更新します。10分を過ぎると、いったん止めて更新し、続きから再開します。");
  else if (phase === "current" && applied && Date.now() - Date.parse(applied.at) < APPLIED_SHOWN_MS) {
    const when = new Date(applied.at).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
    note("applied", "done", "更新しました", `${applied.version.slice(0, 7)} に更新しました（${when}）。`);
  }
  return items;
}

// 押して開く中身。急ぐ順に、全部の文を並べる。
export function UpdateDetail({ update, connection, screen }: { update: UpdateState | undefined; connection?: ConnectionProblem; screen?: ScreenUpdate }) {
  return itemsOf(update, connection, screen).map((item) => (
    <div key={item.key} data-item={item.key}>
      {item.detail}
    </div>
  ));
}

// 更新と接続の状態。出る場所は1つで、「CoS」のあるサイドバーが見えていれば "sidebar"、閉じていれば画面の上の "header"。
// 会話の部分の高さを変えないよう、どちらでも見出しの行に収まる大きさにし、長い文は重ねて開く。
export function UpdateStatus({
  update,
  connection,
  screen,
  place,
  className,
}: {
  update: UpdateState | undefined;
  connection?: ConnectionProblem;
  screen?: ScreenUpdate;
  place: "sidebar" | "header";
  className?: string;
}) {
  const { isMobile, open, openMobile } = useSidebar();
  const sidebarShown = isMobile ? openMobile : open;
  const items = itemsOf(update, connection, screen);
  const top = items[0];
  if (!top || (place === "sidebar") !== sidebarShown) return null;
  const { icon: Icon, chip } = TONE[top.tone];
  return (
    <div className={cn("flex min-w-0", place === "header" && "max-sm:-ml-1", className)} data-part="update-status" data-place={place} data-status={top.key}>
      {connection && (
        <span role="alert" className="sr-only" data-part="connection-problem" data-problem={connection}>
          {CONNECTION[connection].text}
        </span>
      )}
      <Popover.Root>
        <Popover.Trigger
          title={top.label}
          className={cn(
            "flex h-6 min-w-0 cursor-pointer items-center gap-1 rounded-md border px-2 text-xs whitespace-nowrap",
            place === "header" && "max-sm:w-6 max-sm:justify-center max-sm:px-0",
            chip,
          )}
        >
          <Icon aria-hidden className="size-3 shrink-0" />
          <span className={cn("truncate", place === "header" && "max-sm:sr-only")}>{top.label}</span>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner side="bottom" align="start" sideOffset={6} collisionPadding={8} className="z-50">
            <Popover.Popup
              data-part="update-detail"
              aria-label={top.label}
              className="bg-popover text-popover-foreground flex max-h-(--available-height) w-80 max-w-[calc(100vw-1rem)] flex-col gap-2 overflow-y-auto rounded-lg border p-3 text-sm break-words shadow-lg"
            >
              <UpdateDetail update={update} connection={connection} screen={screen} />
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
