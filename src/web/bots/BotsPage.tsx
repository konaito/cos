import { ChevronRightIcon, Loader2Icon } from "lucide-react";
import type { ReactNode } from "react";
import { mono } from "@/components/assistant-ui/elements/surfaces";
import { cn } from "@/lib/utils";
import type { BotDetail, BotSummary, JobSummary } from "../../shared/protocol.ts";
import { Notice } from "../components/Notice.tsx";
import { api } from "../lib/api.ts";
import { firstLine, formatDateTime, STATUS_LABEL } from "../lib/format.ts";
import { Link, paths } from "../lib/router.tsx";
import { useResource, type Resource } from "../lib/useResource.ts";

const chip = cn(mono, "bg-foreground/[0.06] text-foreground/70 rounded-md px-1.5 py-0.5");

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

function Tags({ bot }: { bot: BotSummary }) {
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
      定義の道具の一部は、許していないので止まります。許すには、{settingsFile ?? "設定ファイル"}の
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

function BotRow({ bot, settingsFile }: { bot: BotSummary; settingsFile?: string }) {
  return (
    <li
      className="flex flex-col gap-2 py-5"
      data-bot-name={bot.name}
      data-loadable={String(bot.loadable)}
      data-entrance={String(bot.entrance)}
      data-origin={bot.origin}
      data-access={bot.access}
      data-missing-access={bot.missingAccess}
      data-clash={bot.clash ? "true" : undefined}
      data-loaded-last-run={bot.loadedLastRun === undefined ? undefined : String(bot.loadedLastRun)}
      data-job-count={bot.jobCount}
      data-memory-file-count={bot.memoryFileCount}
    >
      <h2 className="flex items-center gap-2 font-medium">
        <Link href={paths.bot(bot.name)} className="underline-offset-4 hover:underline">
          {bot.name}
        </Link>
        <Tags bot={bot} />
      </h2>
      <RunningJobs bot={bot} />
      <p className="text-foreground/80 text-sm leading-relaxed">{bot.description || "説明がありません"}</p>
      <SkipReason bot={bot} />
      <Permission bot={bot} settingsFile={settingsFile} />
      <Facts bot={bot} />
    </li>
  );
}

function PageState({ resource, what }: { resource: Resource<unknown>; what: string }) {
  if (resource.error) return <Notice tone="error" role="alert" title={`${what}を読み込めませんでした（${resource.error}）`} />;
  return <p className="text-muted-foreground text-sm">{what}を読み込んでいます</p>;
}

export function BotsPage({ bots, agentsDir, settingsFile }: { bots: Resource<BotSummary[]>; agentsDir: string | undefined; settingsFile: string | undefined }) {
  return (
    <div className="flex flex-col gap-4" data-page="bots">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-medium tracking-tight">bot</h1>
        <p className="text-muted-foreground text-sm">
          チャットで「〇〇するbotを作って」と頼むと増えます。追加した定義の置き場は<code className={cn(chip, "mx-1 break-all")}>{`${agentsDir ?? ".claude/agents"}/local`}</code>です。
        </p>
      </header>
      {bots.data ? (
        <ul className="divide-y border-t">
          {bots.data.map((bot) => (
            <BotRow key={bot.file} bot={bot} settingsFile={settingsFile} />
          ))}
        </ul>
      ) : (
        <PageState resource={bots} what="botの一覧" />
      )}
    </div>
  );
}

function JobRow({ job }: { job: JobSummary }) {
  return (
    <li data-job-id={job.jobId} data-job-status={job.status}>
      <Link
        href={paths.conversation(job.conversationId, job.jobId)}
        data-part="job-link"
        className="hover:bg-muted focus-visible:ring-ring/50 flex items-center gap-3 rounded-md px-2 py-2 text-sm transition-colors outline-none focus-visible:ring-1"
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate">{job.description || firstLine(job.prompt)}</span>
          <span className="text-muted-foreground truncate text-xs">{firstLine(job.reply) || firstLine(job.prompt)}</span>
        </span>
        <span className={cn("shrink-0 text-xs", job.status === "done" ? "text-muted-foreground" : "text-foreground")}>{STATUS_LABEL[job.status]}</span>
        <time className="text-muted-foreground shrink-0 text-xs tabular-nums" dateTime={job.startedAt}>
          {formatDateTime(job.startedAt)}
        </time>
        <ChevronRightIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
      </Link>
    </li>
  );
}

function Section({ title, note, children, part }: { title: string; note?: string; children: ReactNode; part?: string }) {
  return (
    <section className="flex flex-col gap-2" data-part={part}>
      <h2 className="text-lg font-semibold">{title}</h2>
      {note && <p className="text-muted-foreground font-mono text-xs break-all">{note}</p>}
      {children}
    </section>
  );
}

const source = "bg-muted/50 overflow-x-auto rounded-md p-4 font-mono text-[13px] leading-relaxed break-words whitespace-pre-wrap";
const empty = "text-muted-foreground text-sm";

function BotDetailBody({ bot }: { bot: BotDetail }) {
  return (
    <div className="flex flex-col gap-10">
      <header className="flex flex-col gap-3">
        <h1 className="flex items-center gap-2 text-2xl font-medium tracking-tight">
          {bot.name}
          <Tags bot={bot} />
        </h1>
        <RunningJobs bot={bot} />
        <p className="text-foreground/80 text-sm leading-relaxed">{bot.description || "説明がありません"}</p>
        <SkipReason bot={bot} />
        <Permission bot={bot} />
        <Facts bot={bot} />
      </header>

      <Section title="過去の仕事">
        {bot.jobs.length === 0 ? (
          <p className={empty} data-part="jobs">
            まだ仕事はありません
          </p>
        ) : (
          <ol className="-mx-2 flex flex-col" data-part="jobs">
            {bot.jobs.map((job) => (
              <JobRow key={`${job.conversationId}/${job.jobId}`} job={job} />
            ))}
          </ol>
        )}
      </Section>

      <Section title="記憶" note={bot.memoryDir} part="memory">
        {bot.memory.length === 0 ? (
          <p className={empty}>まだ記憶はありません</p>
        ) : (
          bot.memory.map((file) => (
            <details key={file.file} data-memory-file={file.file} open={bot.memory.length <= 3} className="flex flex-col">
              <summary className="cursor-pointer py-1 text-sm">
                {file.file}
                <time className="text-muted-foreground ms-2 text-xs" dateTime={file.updatedAt}>
                  {formatDateTime(file.updatedAt)}
                </time>
              </summary>
              <pre className={source}>{file.content}</pre>
            </details>
          ))
        )}
      </Section>

      <Section title="定義" note={bot.file}>
        <pre className={source} data-part="definition">
          {bot.definition}
        </pre>
      </Section>
    </div>
  );
}

export function BotDetailPage({ name }: { name: string }) {
  const bot = useResource((signal) => api.bot(name, signal), 8000);
  return (
    <div data-page="bot" data-bot-detail={name}>
      {bot.data ? <BotDetailBody bot={bot.data} /> : <PageState resource={bot} what={`${name}の定義`} />}
    </div>
  );
}
