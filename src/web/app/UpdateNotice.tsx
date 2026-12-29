import { useSidebar } from "@/components/ui/sidebar";
import type { UpdateState } from "../../shared/protocol.ts";
import { Notice } from "../components/Notice.tsx";

// 反映した版を出しておく長さ。
const APPLIED_SHOWN_MS = 24 * 3_600_000;

const TITLE = {
  needs_owner: "新しいバージョンは、確認して許すまで反映しません。",
  failed: "新しいバージョンの確かめが通らないので、反映していません。",
  rolled_back: "新しいバージョンが起動できず、戻しました。",
  skipped: "自動の更新を見送っています。",
} as const;

// 新しい版を待っているお知らせ。出る場所は1つで、「CoS」のあるサイドバーが見えていれば "sidebar"、閉じていれば画面の上の "header"。
export function WaitingNotice({ update, place, className }: { update: UpdateState | undefined; place: "sidebar" | "header"; className?: string }) {
  const { isMobile, open, openMobile } = useSidebar();
  const sidebarShown = isMobile ? openMobile : open;
  if (!update || update.holding || update.phase !== "waiting" || (place === "sidebar") !== sidebarShown) return null;
  return (
    <p className={`text-xs leading-tight text-muted-foreground ${className ?? ""}`} data-part="update-waiting" data-place={place}>
      {/* 幅が足りないときは、文の切れ目で折り返す */}
      <span className="inline-block">新しいバージョンがあります。</span>
      <span className="inline-block">手が空いたら更新します。</span>
    </p>
  );
}

// update を返さない古いサーバーでは、何も出さない。
export function UpdateNotice({ update }: { update: UpdateState | undefined }) {
  if (!update) return null;
  const { holding, phase, reason, command, applied } = update;
  const problem = phase === "needs_owner" || phase === "failed" || phase === "rolled_back" || phase === "skipped" ? phase : undefined;
  const recent = applied && Date.now() - Date.parse(applied.at) < APPLIED_SHOWN_MS ? applied : undefined;
  const quiet = holding
    ? "更新のため、新しい依頼の開始を後に回しています。送った文は残り、更新の後に自動で始まります。"
    : phase === "current" && recent
        ? `${recent.version.slice(0, 7)} に更新しました（${new Date(recent.at).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}）。`
        : undefined;
  if (!problem && !quiet) return null;
  return (
    <div className="flex flex-col gap-2 px-4 pt-3" data-part="update-notice" data-phase={phase} data-holding={holding || undefined}>
      {quiet && <p className="text-xs text-muted-foreground">{quiet}</p>}
      {problem && (
        <Notice tone="warning" title={TITLE[problem]}>
          {reason && <p className="break-words">{reason}</p>}
          {command && (
            <>
              <p>反映するときは、サーバーのMacのターミナルで次を打ちます。</p>
              <code className="break-all select-all font-mono text-xs">{command}</code>
            </>
          )}
        </Notice>
      )}
    </div>
  );
}
