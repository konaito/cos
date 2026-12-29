import { useState } from "react";
import { summarizeInput } from "../lib/format.ts";
import type { ToolStep } from "../model/jobs.ts";
import { useToolDetail } from "./useToolDetail.ts";

// 流れで省かれた入力は、カードを開くか、1行の箱を読もうとしたときに全文を読む。
export function useToolLine(step: ToolStep, open: boolean) {
  const [wanted, setWanted] = useState(false);
  const { detail, state, retry } = useToolDetail(step, open || wanted);
  const want = (deliberate: boolean) => {
    setWanted(true);
    if (deliberate && state === "failed") retry();
  };
  return { detail, state, retry, line: { text: summarizeInput(detail.input), more: step.omitted === true, onWant: want } };
}
