import { createContext, useContext, useEffect, useState } from "react";
import { TaskCard, type TaskCardState } from "@/components/assistant-ui/elements/task-card";
import { cn } from "@/lib/utils";
import { firstLine, formatDuration, formatEstimate, STATUS_LABEL } from "../lib/format.ts";
import { Link, paths } from "../lib/router.tsx";
import { useNow } from "../lib/useResource.ts";
import { childJobs, elapsedOf, hasJob, runningJobStepsFirst, type Job, type JobStatus } from "../model/jobs.ts";
import { LiveActivity } from "./LiveActivity.tsx";
import { Markdown } from "./Markdown.tsx";
import { Section } from "./Section.tsx";
import { CopyResumeCommand, JobSessionsContext } from "./SessionLink.tsx";
import { StopButton } from "./StopButton.tsx";
import { ToolStepView } from "./ToolStepView.tsx";

export const StopJobContext = createContext<(jobId: string) => Promise<boolean>>(() => Promise.resolve(false));

// URL の #job-<ID> が指す仕事の ID。
export const FocusedJobContext = createContext<string | undefined>(undefined);

const NestedJobContext = createContext(false);

const CARD_STATE: Record<JobStatus, TaskCardState> = {
  running: "working",
  done: "done",
  error: "failed",
  usage_limit: "failed",
  timeout: "failed",
  max_turns: "failed",
  aborted: "cancelled",
};

function RunningChildren({ job }: { job: Job }) {
  const running = childJobs(job).filter((child) => child.status === "running");
  if (running.length === 0) return null;
  return (
    <div data-part="live-children" className="flex flex-col gap-2 pt-2">
      {running.map((child) => (
        <JobCard key={child.jobId} job={child} />
      ))}
    </div>
  );
}

function JobMessage({ text }: { text: string }) {
  return (
    <div data-part="job-message" className="bg-muted ms-auto w-fit max-w-[85%] rounded-xl px-3 py-2">
      <p className="text-muted-foreground text-xs">追加の指示</p>
      <p className="break-words whitespace-pre-wrap">{text}</p>
    </div>
  );
}

function Transcript({ job, running }: { job: Job; running: boolean }) {
  if (job.steps.length === 0 && job.draft === "") {
    return <p className="text-muted-foreground text-xs">{running ? "まだ何も届いていません" : "記録はありません"}</p>;
  }
  return (
    <ol className="flex flex-col gap-1.5 text-sm **:data-[slot=tool-call-row]:text-xs [&_.aui-md_:is(h1,h2,h3)]:text-sm">
      {runningJobStepsFirst(job.steps).map((step) => (
        <li key={step.kind === "job" ? step.job.jobId : step.seq} className={step.kind === "job" ? "-ms-5.5" : undefined}>
          {step.kind === "tool" ? (
            <ToolStepView step={step} running={running} />
          ) : step.kind === "job" ? (
            <JobCard job={step.job} />
          ) : step.kind === "message" ? (
            <JobMessage text={step.text} />
          ) : (
            <Markdown text={step.text} />
          )}
        </li>
      ))}
      {job.draft !== "" && (
        <li>
          <Markdown text={job.draft} />
        </li>
      )}
    </ol>
  );
}

// カードの開け閉め。reveal は、URL が指す仕事がこの仕事の下にあること。
function useJobOpen(job: Job) {
  const [chosenOpen, setChosenOpen] = useState<boolean>();
  const focusedJobId = useContext(FocusedJobContext);
  const focused = focusedJobId === job.jobId;
  // 指された仕事が下にあるときは、そこまで開く。
  const reveal = !focused && focusedJobId !== undefined && hasJob(job, focusedJobId);
  useEffect(() => {
    if (reveal) setChosenOpen(true);
  }, [reveal]);
  const open = chosenOpen ?? (job.status === "error" || reveal);
  return { focused, reveal, open, setOpen: setChosenOpen };
}

function Reply({ job, running }: { job: Job; running: boolean }) {
  if (running) {
    return (
      <p data-part="reply" data-pending="true" className="text-muted-foreground ps-5.5 text-xs">
        報告はまだ届いていません
      </p>
    );
  }
  return (
    <Section part="reply" label="返ってきた報告" defaultOpen>
      {job.reply === "" ? (
        <p className="text-muted-foreground text-sm">本文はありません</p>
      ) : (
        <div className="text-sm [&_.aui-md_:is(h1,h2,h3)]:text-sm">
          <Markdown text={job.reply} />
        </div>
      )}
    </Section>
  );
}

export function JobCard({ job }: { job: Job }) {
  const stopJob = useContext(StopJobContext);
  const sessions = useContext(JobSessionsContext);
  const nested = useContext(NestedJobContext);
  const running = job.status === "running";
  const failed = !running && job.status !== "done";
  const { focused, reveal, open, setOpen } = useJobOpen(job);
  const now = useNow(1000, running);
  const elapsed = elapsedOf(job, now);
  const toolCount = job.steps.filter((step) => step.kind === "tool").length;
  const summary = firstLine(job.reply, 160);

  const collapsedBody = running ? (
    <>
      <LiveActivity job={job} />
      <RunningChildren job={job} />
    </>
  ) : (
    summary !== "" && <p className="text-foreground line-clamp-4 text-xs break-words">{summary}</p>
  );

  return (
    <NestedJobContext value={true}>
      <TaskCard
        id={`job-${job.jobId}`}
        className={cn("data-focused:border-ring max-w-none shrink-0 scroll-mt-2", nested && "data-focused:border-2")}
        data-focused={focused ? "true" : undefined}
        data-job-id={job.jobId}
        data-bot-id={job.botId}
        data-job-status={job.status}
        data-step-count={job.steps.length}
        role="group"
        aria-label={`${job.botId}への依頼`}
        state={CARD_STATE[job.status]}
        nested={nested}
        eyebrow={job.botId || "名前なし"}
        label={job.description || undefined}
        detail={
          running && job.estimate ? (
            <span data-part="estimate" className="text-muted-foreground block text-xs">
              {formatEstimate(job.estimate)}
            </span>
          ) : undefined
        }
        meta={failed ? STATUS_LABEL[job.status] : undefined}
        elapsed={elapsed === undefined ? undefined : formatDuration(elapsed)}
        headerAction={
          running && job.detached ? (
            <StopButton label="止める" aria-label={`${job.botId}を止める`} data-testid="stop-job" onStop={() => stopJob(job.jobId)} />
          ) : undefined
        }
        result={open ? undefined : collapsedBody}
        open={open}
        onOpenChange={setOpen}
      >
        <Section part="prompt" label="渡した依頼文" defaultOpen={false}>
          <pre className="font-sans text-sm leading-relaxed break-words whitespace-pre-wrap">{job.prompt}</pre>
        </Section>
        <Section
          key={running ? "transcript-running" : "transcript-settled"}
          part="transcript"
          label="botの会話"
          hint={toolCount > 0 ? `操作${toolCount}回` : undefined}
          defaultOpen={running || reveal}
          reveal={reveal}
        >
          <Transcript job={job} running={running} />
        </Section>
        <Reply job={job} running={running} />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 ps-5.5">
          <Link href={paths.bot(job.botId)} className="text-muted-foreground hover:text-foreground text-xs underline underline-offset-2">
            {job.botId}の詳細
          </Link>
          {!running && <CopyResumeCommand link={sessions[job.jobId]} target={job.jobId} />}
        </div>
      </TaskCard>
    </NestedJobContext>
  );
}
