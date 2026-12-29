import { ChevronRightIcon, FileTextIcon, GlobeIcon, SearchIcon, TerminalIcon, WrenchIcon, type LucideIcon } from "lucide-react";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { ShimmerLabel } from "@/components/assistant-ui/elements/surfaces";
import { TaskCard, type TaskCardState } from "@/components/assistant-ui/elements/task-card";
import { ToolCall } from "@/components/assistant-ui/elements/tool-call";
import { firstLine, formatDuration, pretty, STATUS_LABEL, summarizeInput, toolLabel } from "../lib/format.ts";
import { Link, paths } from "../lib/router.tsx";
import { useNow } from "../lib/useResource.ts";
import { ScrollLine } from "../components/ScrollLine.tsx";
import { childJobs, hasJob, type Job, type JobStatus, type JobStep, type Step, type ToolStep } from "../model/timeline.ts";
import { Markdown } from "./Markdown.tsx";
import { CopyResumeCommand, JobSessionsContext } from "./SessionLink.tsx";
import { StopButton } from "./StopButton.tsx";
import { useToolDetail } from "./useToolDetail.ts";
import { ToolDetailNotice } from "./ToolDetailNotice.tsx";

export const StopJobContext = createContext<(jobId: string) => Promise<boolean>>(() => Promise.resolve(false));

// URL の #job-<ID> が指す仕事。request は、同じ仕事への案内をもう一度出すときに増える。
export type JobFocus = { jobId?: string; request: number };
const JobFocusContext = createContext<JobFocus>({ request: 0 });

const CARD_STATE: Record<JobStatus, TaskCardState> = {
  running: "working",
  done: "done",
  error: "failed",
  usage_limit: "failed",
  timeout: "failed",
  max_turns: "failed",
  aborted: "cancelled",
};

const TOOL_ICON: Record<string, LucideIcon> = {
  WebSearch: SearchIcon,
  WebFetch: GlobeIcon,
  Bash: TerminalIcon,
  Read: FileTextIcon,
  Write: FileTextIcon,
  Edit: FileTextIcon,
  Glob: SearchIcon,
  Grep: SearchIcon,
};

const LIVE_STEPS = 3;

function toolState(step: ToolStep, jobRunning: boolean): "running" | "ok" | "error" | "lost" {
  if (step.output === undefined) return jobRunning ? "running" : "lost";
  return step.isError ? "error" : "ok";
}

// 流れで省かれた入力は、カードを開くか、1行の箱を読もうとしたときに全文を読む。
function useToolLine(step: ToolStep, open: boolean) {
  const [wanted, setWanted] = useState(false);
  const { detail, state, retry } = useToolDetail(step, open || wanted);
  const want = (deliberate: boolean) => {
    setWanted(true);
    if (deliberate && state === "failed") retry();
  };
  return { detail, state, retry, line: { text: summarizeInput(detail.input), more: step.omitted === true, onWant: want } };
}

export function ToolStepView({ step, running }: { step: ToolStep; running: boolean }) {
  const [open, setOpen] = useState(false);
  const state = toolState(step, running);
  const { detail, state: detailState, retry, line } = useToolLine(step, open);
  return (
    <ToolCall
      data-tool-id={step.id}
      data-tool-name={step.name}
      data-tool-state={state}
      data-tool-detail={detailState}
      label={toolLabel(step.name)}
      activeLabel={toolLabel(step.name)}
      query={line.text}
      queryMore={line.more}
      onQueryWant={line.onWant}
      request={pretty(detail.input)}
      notice={<ToolDetailNotice state={detailState} onRetry={retry} />}
      result={detail.output ?? (state === "running" ? "実行中です" : "結果は記録されていません")}
      running={state === "running"}
      failed={state === "error" || state === "lost"}
      open={open}
      onOpenChange={setOpen}
    />
  );
}

function Section(props: { part: string; label: string; hint?: string; defaultOpen: boolean; reveal?: number; children: ReactNode }) {
  const [open, setOpen] = useState(props.defaultOpen);
  useEffect(() => {
    if (props.reveal !== undefined) setOpen(true);
  }, [props.reveal]);
  return (
    <details data-part={props.part} open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="group/section">
      <summary className="text-muted-foreground hover:text-foreground/90 focus-visible:ring-ring/50 flex cursor-pointer list-none items-center gap-2 rounded-md py-1 text-[13.5px] transition-colors outline-none focus-visible:ring-1">
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 opacity-60 transition-transform duration-200 group-open/section:rotate-90 motion-reduce:transition-none"
        />
        <span className="shrink-0">{props.label}</span>
        {props.hint && <span className="ms-auto shrink-0 text-xs">{props.hint}</span>}
      </summary>
      <div className="ps-5.5 pt-1.5 pb-2">{props.children}</div>
    </details>
  );
}

type OwnStep = Exclude<Step, JobStep>;

function LiveStep({ step, active }: { step: OwnStep; active: boolean }) {
  if (step.kind === "text") return <p className="line-clamp-4 break-words">{firstLine(step.text, 160)}</p>;
  if (step.kind === "message") return <p className="line-clamp-4 break-words">追加の指示 {firstLine(step.text, 160)}</p>;
  return <LiveTool step={step} active={active} />;
}

function LiveTool({ step, active }: { step: ToolStep; active: boolean }) {
  const Icon = TOOL_ICON[step.name] ?? WrenchIcon;
  const { line } = useToolLine(step, false);
  return (
    <div className="flex items-center gap-2">
      <Icon aria-hidden className="size-3.5 shrink-0" />
      <ShimmerLabel active={active} className="shrink-0">
        {toolLabel(step.name)}
      </ShimmerLabel>
      <ScrollLine {...line} />
    </div>
  );
}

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

function LiveActivity({ job }: { job: Job }) {
  const draft = job.draft.trim();
  const recent = job.steps.filter((step): step is OwnStep => step.kind !== "job").slice(draft === "" ? -LIVE_STEPS : -(LIVE_STEPS - 1));
  return (
    <ol data-part="live" className="text-muted-foreground flex flex-col gap-1.5 text-[13px]">
      {recent.length === 0 && draft === "" && (
        <li>
          <ShimmerLabel>依頼文を読んでいます</ShimmerLabel>
        </li>
      )}
      {recent.map((step) => (
        <li key={step.seq}>
          <LiveStep step={step} active={step.kind === "tool" && step.output === undefined} />
        </li>
      ))}
      {draft !== "" && <li className="text-foreground/80 line-clamp-4 break-words">{firstLine(draft.split("\n").at(-1) ?? draft, 160)}</li>}
    </ol>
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
    return <p className="text-muted-foreground text-sm">{running ? "まだ何も届いていません" : "記録はありません"}</p>;
  }
  return (
    <ol className="flex flex-col gap-1.5 text-sm">
      {job.steps.map((step) => (
        <li key={step.seq}>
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

function elapsedOf(job: Job, now: number): number | undefined {
  if (job.status === "running") return Math.max(0, now - Date.parse(job.startedAt));
  if (job.durationMs !== undefined && job.durationMs > 0) return job.durationMs;
  if (job.endedAt) return Date.parse(job.endedAt) - Date.parse(job.startedAt);
  return undefined;
}

export function JobCard({ job }: { job: Job }) {
  const stopJob = useContext(StopJobContext);
  const sessions = useContext(JobSessionsContext);
  const running = job.status === "running";
  const failed = !running && job.status !== "done";
  const [chosenOpen, setChosenOpen] = useState<boolean>();
  const focus = useContext(JobFocusContext);
  const focused = focus.jobId === job.jobId;
  // 指された仕事が下にあるときは、そこまで開く。
  const reveal = !focused && focus.jobId !== undefined && hasJob(job, focus.jobId) ? focus.request : undefined;
  useEffect(() => {
    if (reveal !== undefined) setChosenOpen(true);
  }, [reveal]);
  const open = chosenOpen ?? (job.status === "error" || reveal !== undefined);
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
    summary !== "" && <p className="line-clamp-4 text-[13px] break-words">{summary}</p>
  );

  return (
    <TaskCard
      id={`job-${job.jobId}`}
      className="data-focused:border-ring max-w-none shrink-0 scroll-mt-2"
      data-focused={focused ? "true" : undefined}
      data-job-id={job.jobId}
      data-bot-id={job.botId}
      data-job-status={job.status}
      data-step-count={job.steps.length}
      role="group"
      aria-label={`${job.botId}への依頼`}
      state={CARD_STATE[job.status]}
      label={
        <span className="block break-words whitespace-normal">
          <span className="font-medium">{job.botId || "名前なし"}</span>
          <span className="text-muted-foreground ms-2">{job.description}</span>
        </span>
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
      onOpenChange={setChosenOpen}
    >
      <Section part="prompt" label="渡した依頼文" defaultOpen={false}>
        <pre className="font-sans text-sm leading-relaxed break-words whitespace-pre-wrap">{job.prompt}</pre>
      </Section>
      <Section
        key={running ? "transcript-running" : "transcript-settled"}
        part="transcript"
        label="botの会話"
        hint={toolCount > 0 ? `操作${toolCount}回` : undefined}
        defaultOpen={running || reveal !== undefined}
        reveal={reveal}
      >
        <Transcript job={job} running={running} />
      </Section>
      {running ? (
        <p data-part="reply" data-pending="true" className="text-muted-foreground ps-5.5 text-[13.5px]">
          報告はまだ届いていません
        </p>
      ) : (
        <Section part="reply" label="返ってきた報告" defaultOpen>
          {job.reply === "" ? (
            <p className="text-muted-foreground text-sm">本文はありません</p>
          ) : (
            <div className="text-sm">
              <Markdown text={job.reply} />
            </div>
          )}
        </Section>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 ps-5.5">
        <Link href={paths.bot(job.botId)} className="text-muted-foreground hover:text-foreground text-xs underline underline-offset-2">
          {job.botId}の詳細
        </Link>
        {!running && <CopyResumeCommand link={sessions[job.jobId]} target={job.jobId} />}
      </div>
    </TaskCard>
  );
}

// 右のバーに並べる仕事のカード。新しい仕事を上にする。
export function JobList({ jobs, focus }: { jobs: Job[]; focus: JobFocus }) {
  const { jobId, request } = focus;
  const present = jobId !== undefined && jobs.some((job) => hasJob(job, jobId));
  useEffect(() => {
    if (!present) return;
    const timer = setTimeout(() => document.getElementById(`job-${jobId}`)?.scrollIntoView({ block: "start", behavior: "instant" }), 120);
    return () => clearTimeout(timer);
  }, [present, jobId, request]);
  if (jobs.length === 0) return null;
  return (
    <JobFocusContext value={focus}>
      <div data-part="job-list" className="flex flex-col gap-2 p-2">
        {jobs.toReversed().map((job) => (
          <JobCard key={job.jobId} job={job} />
        ))}
      </div>
    </JobFocusContext>
  );
}
