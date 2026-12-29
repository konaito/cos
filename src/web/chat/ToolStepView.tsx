import { useState } from "react";
import { ToolCall } from "@/components/assistant-ui/elements/tool-call";
import { pretty, toolLabel } from "../lib/format.ts";
import type { ToolStep } from "../model/jobs.ts";
import { ToolDetailNotice } from "./ToolDetailNotice.tsx";
import { useToolLine } from "./useToolLine.ts";

function toolState(step: ToolStep, jobRunning: boolean): "running" | "ok" | "error" | "lost" {
  if (step.output === undefined) return jobRunning ? "running" : "lost";
  return step.isError ? "error" : "ok";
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
