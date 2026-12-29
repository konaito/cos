import type { LimitInfo, ServerState } from "../../shared/protocol.ts";
import { formatDateTime, formatRemaining, profileLabel } from "../lib/format.ts";
import { useNow } from "../lib/useResource.ts";
import { Notice } from "../components/Notice.tsx";
import type { RunItem } from "../model/timeline.ts";

const LIMIT_TYPE_LABEL: Record<string, string> = {
  five_hour: "5時間枠",
  seven_day: "週の枠",
  seven_day_opus: "週の枠（Opus）",
  seven_day_sonnet: "週の枠（Sonnet）",
  seven_day_overage_included: "週の枠（追加分を含む）",
  overage: "追加の利用分",
};

function limitTypeLabel(limitType: string | undefined): string | undefined {
  if (!limitType) return undefined;
  return LIMIT_TYPE_LABEL[limitType] ?? limitType;
}

type Shown = { limit: LimitInfo; profile?: string; source: "conversation" | "server" };

function pick(serverLimit: ServerState["limit"], run: RunItem | undefined): Shown | undefined {
  if (run?.status === "usage_limit") {
    return {
      limit: run.limit ?? { message: run.detail ?? "利用上限に達しました" },
      profile: run.profile,
      source: "conversation",
    };
  }
  if (serverLimit) return { limit: serverLimit, profile: serverLimit.profile, source: "server" };
  return undefined;
}

export function LimitBanner({ serverLimit, run }: { serverLimit: ServerState["limit"]; run?: RunItem }) {
  const shown = pick(serverLimit, run);
  const now = useNow(20_000, shown !== undefined);
  if (!shown) return null;

  const { limit, profile, source } = shown;
  const resetsAtMs = limit.resetsAt === undefined ? undefined : limit.resetsAt * 1000;
  const expired = resetsAtMs !== undefined && resetsAtMs <= now;
  const kind = limitTypeLabel(limit.limitType);
  const which = [profile === "all" ? "すべてのアカウント" : profileLabel(profile), kind].filter(Boolean).join("・");

  return (
    <Notice
      tone={expired ? "neutral" : "warning"}
      role="status"
      data-testid="limit-banner"
      data-resets-at={limit.resetsAt ?? ""}
      data-expired={String(expired)}
      data-source={source}
      title={`利用上限に達しました${which ? `（${which}）` : ""}`}
    >
      {resetsAtMs === undefined ? (
        <p>{limit.message}</p>
      ) : (
        <p>
          <time dateTime={new Date(resetsAtMs).toISOString()}>{formatDateTime(resetsAtMs)}</time>
          {expired ? "に解除されました。もう一度送信できます。" : `に解除されます（${formatRemaining(resetsAtMs - now)}）。`}
        </p>
      )}
    </Notice>
  );
}
