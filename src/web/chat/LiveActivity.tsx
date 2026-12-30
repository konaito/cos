import { FileTextIcon, GlobeIcon, SearchIcon, TerminalIcon, WrenchIcon, type LucideIcon } from "lucide-react";
import { ShimmerLabel } from "@/components/assistant-ui/elements/surfaces";
import { ScrollLine } from "../components/ScrollLine.tsx";
import { firstLine, toolLabel } from "../lib/format.ts";
import type { Job, JobStep, Step, ToolStep } from "../model/jobs.ts";
import { useToolLine } from "./useToolLine.ts";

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
  if (step.kind === "text") return <p className="text-foreground line-clamp-4 break-words">{firstLine(step.text, 160)}</p>;
  if (step.kind === "message") return <p className="text-foreground line-clamp-4 break-words">追加の指示 {firstLine(step.text, 160)}</p>;
  return <LiveTool step={step} active={active} />;
}

function LiveTool({ step, active }: { step: ToolStep; active: boolean }) {
  const Icon = TOOL_ICON[step.name] ?? WrenchIcon;
  const { line } = useToolLine(step, false);
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
      <Icon aria-hidden className="size-3.5 shrink-0" />
      <ShimmerLabel active={active} className="shrink-0">
        {toolLabel(step.name)}
      </ShimmerLabel>
      <ScrollLine {...line} className="max-w-fit grow basis-16" />
    </div>
  );
}

// 動いている仕事の、閉じたカードに出す最近の動き。
export function LiveActivity({ job }: { job: Job }) {
  const draft = job.draft.trim();
  const recent = job.steps.filter((step): step is OwnStep => step.kind !== "job").slice(draft === "" ? -LIVE_STEPS : -(LIVE_STEPS - 1));
  return (
    <ol data-part="live" className="text-muted-foreground flex flex-col gap-1.5 text-xs">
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
      {draft !== "" && <li className="text-foreground line-clamp-4 break-words">{firstLine(draft.split("\n").at(-1) ?? draft, 160)}</li>}
    </ol>
  );
}
