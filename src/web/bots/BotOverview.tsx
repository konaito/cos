import { Loader2Icon } from "lucide-react";
import type { ReactNode } from "react";
import { mono } from "@/components/assistant-ui/elements/surfaces";
import { cn } from "@/lib/utils";
import type { BotSummary } from "../../shared/protocol.ts";
import { formatDateTime } from "../lib/format.ts";
import { Link, paths } from "../lib/router.tsx";

export const chip = cn(mono, "bg-foreground/[0.06] text-foreground/70 rounded-md px-1.5 py-0.5");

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
      className="hover:text-foreground/80 flex items-center gap-2 text-sm"
    >
      <Loader2Icon aria-hidden className="size-3.5 shrink-0 animate-spin text-blue-500 motion-reduce:animate-none" />
      <span className="truncate">{job.description}</span>
    </Link>
  ));
}

function SkipReason({ bot }: { bot: BotSummary }) {
  if (bot.loadable || !bot.skipReason) return null;
  return (
    <p className="text-destructive text-sm" data-part="skip-reason">
      {bot.skipReason}
    </p>
  );
}

function Permission({ bot, settingsFile }: { bot: BotSummary; settingsFile?: string }) {
  if (bot.clash) {
    return (
      <p className="text-destructive text-sm" data-part="clash">
        {bot.clash}
      </p>
    );
  }
  if (!bot.missingAccess) return null;
  return (
    <p className="text-sm" data-part="missing-access">
      {bot.access === "none" ? "定義の道具を使う権限が無いので、立てられません。" : bot.narrowed ? `${bot.narrowed}。` : "定義の道具の一部は、許していないので止まります。"}許すには、{settingsFile ?? "設定ファイル"}の
      <code className={cn(chip, "mx-1")}>{`bots.${bot.name}.access`}</code>に
      <code className={cn(chip, "mx-1")}>{`"${bot.missingAccess}"`}</code>と書きます。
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
    bot.maxTurns !== undefined ? `最大${bot.maxTurns}ターン` : undefined,
  ].filter((fact): fact is string => Boolean(fact));
}

function Facts({ bot }: { bot: BotSummary }) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-muted-foreground text-xs">{factsOf(bot).join(" · ")}</p>
      {bot.tools && bot.tools.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label="使える道具">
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

export function BotOverview({ bot, settingsFile }: { bot: BotSummary; settingsFile?: string }) {
  return (
    <>
      <RunningJobs bot={bot} />
      <p className="text-foreground/80 text-sm leading-relaxed">{bot.description || "説明がありません"}</p>
      <SkipReason bot={bot} />
      <Permission bot={bot} settingsFile={settingsFile} />
      <Facts bot={bot} />
    </>
  );
}
