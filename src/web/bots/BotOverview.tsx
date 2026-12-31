import { Loader2Icon } from "lucide-react";
import type { ReactNode } from "react";
import { mono } from "@/components/assistant-ui/elements/surfaces";
import { cn } from "@/lib/utils";
import type { BotSummary } from "../../shared/protocol.ts";
import { formatDateTime } from "../lib/format.ts";
import { Link, paths } from "../lib/router.tsx";

export const chip = cn(mono, "bg-secondary text-muted-foreground rounded-md px-1.5 py-0.5");

function Tag({ children }: { children: ReactNode }) {
  return <span className="bg-secondary text-secondary-foreground rounded-md px-1.5 py-0.5 text-xs font-normal">{children}</span>;
}

const ACCESS_LABEL: Record<BotSummary["access"], string> = {
  none: "読むだけ",
  read: "読むだけ",
  write: "書き込みあり",
  manage: "開発の管理",
  implement: "実装",
  verify: "検証",
};

export function Tags({ bot }: { bot: BotSummary }) {
  return (
    <>
      <Tag>{bot.origin === "local" ? "追加" : "標準"}</Tag>
      {bot.entrance && <Tag>窓口</Tag>}
      {!bot.loadable && <Tag>読み込み不可</Tag>}
      {bot.loadable && bot.loadedLastRun === false && <Tag>前回の依頼で読み込まれていません</Tag>}
    </>
  );
}

function RunningJobs({ bot }: { bot: BotSummary }) {
  return bot.runningJobs.map((job) => (
    <Link
      key={`${job.conversationId}/${job.jobId}`}
      href={paths.conversation(job.conversationId, job.jobId)}
      className="hover:underline flex items-center gap-2 rounded-md text-sm"
    >
      <Loader2Icon aria-hidden className="size-3.5 shrink-0 animate-spin text-icon-review motion-reduce:animate-none" />
      <span className="truncate">{job.description}</span>
    </Link>
  ));
}

function SkipReason({ bot }: { bot: BotSummary }) {
  if (bot.loadable || !bot.skipReason) return null;
  return (
    <p className="text-destructive text-sm font-medium" data-part="skip-reason">
      {bot.skipReason}
    </p>
  );
}

function Clash({ bot }: { bot: BotSummary }) {
  if (!bot.clash) return null;
  return (
    <p className="text-destructive text-sm font-medium" data-part="clash">
      {bot.clash}
    </p>
  );
}

function factsOf(bot: BotSummary): string[] {
  return [
    bot.entrance || !bot.loadable ? undefined : ACCESS_LABEL[bot.access],
    `仕事${bot.jobCount}件`,
    `記憶${bot.memoryFileCount}ファイル`,
    bot.lastJobAt ? `最後の仕事 ${formatDateTime(bot.lastJobAt)}` : undefined,
    bot.model,
    bot.maxTurns !== undefined ? `1回の作業で最大${bot.maxTurns}ターン` : undefined,
    bot.maxTotalTurns !== undefined ? `合計で最大${bot.maxTotalTurns}ターン` : undefined,
  ].filter((fact): fact is string => Boolean(fact));
}

function Facts({ bot }: { bot: BotSummary }) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-muted-foreground text-xs">{factsOf(bot).join(" · ")}</p>
      {bot.tools && bot.tools.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label="使えるツール">
          {bot.tools.map((tool) => (
            <li key={tool} className={chip}>
              {tool}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function BotOverview({ bot }: { bot: BotSummary }) {
  return (
    <>
      <RunningJobs bot={bot} />
      <p className="text-sm leading-relaxed">{bot.description || "説明がありません"}</p>
      <SkipReason bot={bot} />
      <Clash bot={bot} />
      <Facts bot={bot} />
    </>
  );
}
