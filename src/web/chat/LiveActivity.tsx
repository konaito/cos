import { FileTextIcon, GlobeIcon, SearchIcon, TerminalIcon, WrenchIcon, type LucideIcon } from "lucide-react";
import { mono, ShimmerLabel } from "@/components/assistant-ui/elements/surfaces";
import { cn } from "@/lib/utils";
import { firstLine, summarizeInput, toolLabel } from "../lib/format.ts";
import type { Job, JobStep, Step } from "../model/jobs.ts";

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

type OwnStep = Exclude<Step, JobStep>;

function LiveStep({ step, active }: { step: OwnStep; active: boolean }) {
  if (step.kind === "text") return <p className="line-clamp-4 break-words">{firstLine(step.text, 160)}</p>;
  if (step.kind === "message") return <p className="line-clamp-4 break-words">追加の指示 {firstLine(step.text, 160)}</p>;
  const Icon = TOOL_ICON[step.name] ?? WrenchIcon;
  return (
    <div className="flex items-start gap-2">
      <Icon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <ShimmerLabel active={active} className="shrink-0">
        {toolLabel(step.name)}
      </ShimmerLabel>
      <span className={cn(mono, "bg-foreground/[0.06] text-foreground/70 line-clamp-4 min-w-0 rounded-md px-1.5 py-0.5 break-all")}>
        {summarizeInput(step.input)}
      </span>
    </div>
  );
}

// 動いている仕事の、閉じたカードに出す最近の動き。
export function LiveActivity({ job }: { job: Job }) {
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
