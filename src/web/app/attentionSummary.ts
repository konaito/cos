import { ATTENTION_KINDS, isFresh, type AttentionItem, type AttentionKind, type AttentionState } from "../../shared/attention.ts";
import { ATTENTION_NAME } from "../components/AttentionMark.tsx";
import type { Resource } from "../lib/useResource.ts";

export type AttentionSummary = {
  loaded: boolean;
  // 読めなかったときは、前の数を出したまま「?」を付ける。0件には見せない。
  unsure: boolean;
  items: AttentionItem[];
  counts: (readonly [AttentionKind, number])[];
  fresh: AttentionItem[];
  older: { kind: AttentionKind; items: AttentionItem[] }[];
  running?: AttentionState["running"];
  label: string;
};

// 未読は、会話の末尾を見ると消える。ほかは仕事が残っている印なので、片付くか、「対応済みにする」で消す。
export const canAck = (item: AttentionItem) => item.kind !== "review";

export const ackableIn = (items: AttentionItem[], conversationId: string | undefined) => items.filter((item) => item.conversationId === conversationId && canAck(item));

export function summarizeAttention({ data, reason }: Pick<Resource<AttentionState>, "data" | "reason">): AttentionSummary {
  const unsure = reason !== undefined;
  const items = data?.items ?? [];
  const counts = ATTENTION_KINDS.map((kind) => [kind, items.filter((item) => item.kind === kind).length] as const).filter(([, count]) => count > 0);
  const fresh = items.filter((item) => isFresh(item));
  const older = ATTENTION_KINDS.map((kind) => ({ kind, items: items.filter((item) => item.kind === kind && !fresh.includes(item)) })).filter((group) => group.items.length > 0);
  const running = data?.running;
  const bots = running?.bots ?? 0;
  const label = [
    unsure ? "対応待ちを確かめられません" : data ? `対応待ち${items.length}件` : "対応待ちを読み込み中",
    ...counts.map(([kind, count]) => `${ATTENTION_NAME[kind]}${count}件`),
    fresh.length > 0 ? `この24時間に${fresh.length}件` : "",
    bots > 0 ? `全体で${bots}体のbotが実行中` : "",
  ]
    .filter(Boolean)
    .join("。");
  return { loaded: data !== undefined, unsure, items, counts, fresh, older, running, label };
}
