import { useAuiState, useMessagePartText } from "@assistant-ui/react";
import type { ThreadComponents } from "@/components/assistant-ui/elements/thread.aui";
import type { DelegateArtifact, RunMeta as RunMetaData, ToolArtifact } from "../model/thread.ts";
import type { RunItem } from "../model/timeline.ts";
import { TextSeqContext } from "./commandContext.ts";
import { ReplyText } from "./ReplyText.tsx";
import { RunActivity, RunMeta, RunNotice } from "./RunFooter.tsx";
import { ToolStepView } from "./ToolStepView.tsx";

function useRun(): RunItem | undefined {
  return useAuiState((s) => (s.message.metadata.custom as Partial<RunMetaData>).run);
}

// 本文のコードブロックを動かすときに、控えのどの出来事かを指せるようにする。書きかけの本文には番号が無い。
function TextPart() {
  const { text } = useMessagePartText();
  const step = useRun()?.parts.findLast((part) => part.kind === "text" && part.text === text);
  return (
    <TextSeqContext value={step?.kind === "text" ? step.seq : undefined}>
      <ReplyText />
    </TextSeqContext>
  );
}

function ToolPart({ artifact }: { artifact?: unknown }) {
  const data = artifact as DelegateArtifact | ToolArtifact | undefined;
  // bot の稼働は会話の中に置かない。右のバーに出す。
  if (data?.kind === "tool") return <ToolStepView step={data.step} running={data.step.output === undefined && !data.step.abandoned} />;
  return null;
}

function MessageStatus() {
  const run = useRun();
  if (!run) return null;
  return (
    <>
      <RunActivity run={run} />
      <RunNotice run={run} />
    </>
  );
}

function MessageMeta() {
  const run = useRun();
  return run ? <RunMeta run={run} /> : null;
}

export const MESSAGE_PARTS: ThreadComponents = { ToolCall: ToolPart, MessageStatus, MessageMeta, Text: TextPart };
