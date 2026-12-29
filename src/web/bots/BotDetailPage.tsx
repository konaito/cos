import { ChevronRightIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import type { BotDetail, JobSummary } from "../../shared/protocol.ts";
import { api } from "../lib/api.ts";
import { firstLine, formatDateTime, STATUS_LABEL } from "../lib/format.ts";
import { Link, paths } from "../lib/router.tsx";
import { useResource } from "../lib/useResource.ts";
import { BotOverview, Tags } from "./BotOverview.tsx";
import { PageState } from "./PageState.tsx";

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
        <BotOverview bot={bot} />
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
