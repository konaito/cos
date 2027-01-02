import { useState } from "react";
import type { AckRequest } from "../../shared/attention.ts";
import { ACK_FLASH_MS, ackId, holdsRow, type AckProgress } from "../lib/ackProgress.ts";
import { api } from "../lib/api.ts";

// 一覧の印から対応済みにする。行が見出しを移っても続くように、状態は一覧が持つ。
export function useRowAck(onAcked: () => void) {
  const [progress, setProgress] = useState<ReadonlyMap<string, AckProgress>>(new Map());
  const put = (id: string, next: AckProgress) => setProgress((all) => new Map(all).set(id, next));

  const ack = async (id: string, acks: readonly AckRequest[]) => {
    if (holdsRow(progress.get(id))) return;
    const acked = acks.map(ackId);
    put(id, { phase: "sending", acked });
    const results = await Promise.allSettled(acks.map(({ key, fingerprint }) => api.ack({ key, fingerprint })));
    const failed = results.some((result) => result.status === "rejected");
    put(id, { phase: failed ? "failed" : "flashing", acked });
    onAcked();
    if (!failed) setTimeout(() => put(id, { phase: "saved", acked }), ACK_FLASH_MS);
  };

  return { progress, ack };
}
