import { Fragment, useContext } from "react";
import { ShimmerLabel } from "@/components/assistant-ui/elements/surfaces";
import { Button } from "@/components/ui/button";
import { Notice, type NoticeTone } from "../components/Notice.tsx";
import { formatDuration, profileLabel, replyTime } from "../lib/format.ts";
import { useToday } from "../lib/useResource.ts";
import { jobsOf } from "../model/queries.ts";
import type { RunItem } from "../model/timeline.ts";
import { RetryContext } from "./retryContext.ts";

type EndStatus = Exclude<RunItem["status"], "running" | "done">;

function activityOf(run: RunItem): string | undefined {
  const attached = jobsOf(run).filter((job) => !job.detached);
  if (attached.some((job) => job.status === "running")) return undefined;
  if (run.draft !== "") return undefined;
  if (run.profile === undefined) return run.retried ? "もう一度試しています" : "起動しています";
  if (run.fromNotices || attached.length > 0) return "報告をまとめています";
  return run.retried ? "もう一度試しています" : "考えています";
}

export function RunActivity({ run }: { run: RunItem }) {
  if (run.status !== "running") return null;
  const activity = activityOf(run);
  if (!activity) return null;
  return (
    <p className="text-muted-foreground text-sm" data-part="run-activity" aria-live="polite">
      <ShimmerLabel>{activity}</ShimmerLabel>
    </p>
  );
}

const NOTICE_TITLE: Record<EndStatus, string> = {
  usage_limit: "利用上限に達したため停止しました",
  timeout: "時間切れで停止しました",
  max_turns: "ターン数の上限に達したため停止しました",
  error: "エラーで停止しました",
  aborted: "途中で停止しました",
};

const NOTICE_TONE: Record<EndStatus, NoticeTone> = {
  usage_limit: "warning",
  timeout: "warning",
  max_turns: "warning",
  error: "error",
  aborted: "neutral",
};

function RetryButton({ run }: { run: RunItem }) {
  const { runId, pending, disabled, retry } = useContext(RetryContext);
  if (run.id !== runId) return null;
  return (
    <Button variant="outline" size="sm" className="mt-1 self-start" data-testid="retry-run" disabled={disabled || pending} onClick={retry}>
      {pending ? "やり直しています…" : "もう一度試す"}
    </Button>
  );
}

export function RunNotice({ run }: { run: RunItem }) {
  if (run.status === "running" || run.status === "done") return null;
  const detail = run.detail?.trim();
  return (
    <Notice
      tone={NOTICE_TONE[run.status]}
      role="status"
      data-part="run-notice"
      data-status={run.status}
      data-interrupted={run.interrupted ? "true" : undefined}
      data-paused={run.paused ? "true" : undefined}
      title={run.paused ? "サーバーの更新のために、途中で止めました" : run.interrupted ? "サーバーが停止したため、この依頼は途中で終わりました" : NOTICE_TITLE[run.status]}
    >
      {run.paused && <p>続きは、更新の後に自動で始まります。</p>}
      {run.interrupted && <p>同じ内容をもう一度送信してください。</p>}
      {run.held && <p>自動では再開しません。まだ渡せていない文や bot の知らせは、次に何か送ったときに渡します。</p>}
      {run.status === "error" && detail && (
        <pre className="max-h-60 overflow-auto font-mono text-xs leading-relaxed break-words whitespace-pre-wrap">{detail}</pre>
      )}
      <RetryButton run={run} />
    </Notice>
  );
}

export function RunMeta({ run }: { run: RunItem }) {
  useToday();
  if (run.status === "running" || run.continued) return null;
  const facts = [
    run.durationMs !== undefined ? formatDuration(run.durationMs) : undefined,
    run.turns !== undefined ? `${run.turns}ターン` : undefined,
    run.model,
    profileLabel(run.profile),
  ].filter((fact): fact is string => Boolean(fact));
  // 中断扱いの返事の endedAt は、サーバーを立て直した時刻か次の文が届いた時刻で、返事の時刻ではない。
  const made = run.interrupted ? undefined : replyTime(run.endedAt);
  const parts = [
    ...(made
      ? [
          <time className="whitespace-nowrap" dateTime={made.iso} title={made.exact}>
            {made.label}
          </time>,
        ]
      : []),
    ...facts.map((fact) => <span className="whitespace-nowrap">{fact}</span>),
  ];
  if (parts.length === 0) return null;
  return (
    <p className="text-muted-foreground text-xs" data-part="run-meta">
      {parts.map((part, index) => (
        <Fragment key={index}>
          {index > 0 && " · "}
          {part}
        </Fragment>
      ))}
    </p>
  );
}
