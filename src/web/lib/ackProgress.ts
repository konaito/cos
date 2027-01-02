import type { AckRequest } from "../../shared/attention.ts";

export const ACK_FLASH_MS = 900;

export type AckProgress = { phase: "sending" | "flashing" | "saved" | "failed"; acked: readonly string[] };

export const ackId = ({ key, fingerprint }: AckRequest) => JSON.stringify([key, fingerprint]);

// 緑の点滅が見える前に、行が日付の見出しへ移らないようにする。
export const holdsRow = (progress: AckProgress | undefined) => progress?.phase === "sending" || progress?.phase === "flashing";

// saved の後も対応待ちの読み直しが届くまでは、消した印が残っている。その間は緑のままにする。
export function showsDone(progress: AckProgress | undefined, acks: readonly AckRequest[]): boolean {
  if (progress?.phase === "flashing") return true;
  return progress?.phase === "saved" && acks.length > 0 && acks.every((ack) => progress.acked.includes(ackId(ack)));
}
