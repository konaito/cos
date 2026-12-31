import { basename } from "node:path";
import { ATTENTION_KINDS, type AttentionItem } from "../shared/attention.ts";
import type { LogEvent } from "../shared/protocol.ts";
import { withReason } from "../shared/reason.ts";
import type { Mark } from "./attention-log.ts";
import type { Place, Sighting } from "./attention-trail.ts";
import type { PrCheck, WorktreeCheck } from "./probe.ts";

// damagedAt は、控えの壊れた行を直せないまま落とした時刻。unwrittenFrom と savedAt は、知らせの解消を見分けるのに使う。
export type ConversationLog = { events: LogEvent[]; revision?: number; damaged: boolean; damagedAt?: string; unwrittenFrom?: number; savedAt?: string };
type Acks = Readonly<Record<string, string>>;

export function unreadableItem(place: Place, updatedAt: string): AttentionItem {
  return { ...place, key: `damaged:${place.conversationId}`, fingerprint: `unreadable:${updatedAt}`, kind: "failed", text: "会話を読み込めないので、仕事の状態を確認できません", check: "unknown", since: updatedAt };
}

export function damagedItem(place: Place, { events, damaged, damagedAt }: ConversationLog, lastStatus: string | undefined): AttentionItem | undefined {
  // 動いたことがあるのに控えが空なら、作り直せていない。
  const lost = events.length === 0 && lastStatus !== undefined;
  if (!damaged && !lost && !damagedAt) return undefined;
  return { ...place, key: `damaged:${place.conversationId}`, fingerprint: damagedAt ?? "damaged", kind: "failed", text: "会話の保存データが壊れているか見つからないので、仕事の状態を確認できません", check: "unknown", since: damagedAt ?? events.at(-1)?.at ?? "" };
}

// 控えの番号は作り直すと変わるので、対応済みの境目は時刻で持つ。
const afterAck = (marks: readonly Mark[], ackedAt = "") => marks.filter((mark) => mark.at > ackedAt);

export function failedItem(place: Place, marks: readonly Mark[], acks: Acks): AttentionItem | undefined {
  const key = `failed:${place.conversationId}`;
  const failed = afterAck(marks, acks[key]);
  const last = failed.at(-1);
  return last && { ...place, key, fingerprint: last.at, kind: "failed", text: failed.length > 1 ? `${last.text.replace(/。$/, "")}。ほか${failed.length - 1}件` : last.text, jobId: last.jobId, since: last.at };
}

export function reviewItem(place: Place, mark: Mark | undefined, acks: Acks): AttentionItem | undefined {
  const key = `review:${place.conversationId}`;
  const [review] = afterAck(mark ? [mark] : [], acks[key]);
  return review && { ...place, key, fingerprint: review.at, kind: "review", text: review.text, jobId: review.jobId, since: review.at };
}

const checkOf = (result: { state: string } | undefined): AttentionItem["check"] => (result === undefined ? "pending" : result.state === "unknown" ? "unknown" : undefined);

export function worktreeItem({ value: path, at, conversationId, conversationTitle }: Sighting, result: Extract<WorktreeCheck, { state: "unshipped" | "unknown" }> | undefined): AttentionItem {
  return {
    conversationId,
    conversationTitle,
    key: `work:${path}`,
    // 確かめられないまま対応済みにした後でも、同じ場所にまた作れば出る。
    fingerprint: result === undefined ? `pending:${at}` : result.state === "unshipped" ? result.mark : `unknown:${at}:${result.mark ?? ""}`,
    kind: "unshipped",
    text: `${basename(path)}: ${result === undefined ? "状態を確認しています" : result.why}`,
    check: checkOf(result),
    since: at,
  };
}

export function prItem({ value: url, at, conversationId, conversationTitle }: Sighting, result: PrCheck | undefined): AttentionItem | undefined {
  if (result?.state === "MERGED" || result?.state === "CLOSED") return undefined;
  const name = url.replace("https://github.com/", "").replace("/pull/", "#");
  return {
    conversationId,
    conversationTitle,
    key: `pr:${url}`,
    fingerprint: result?.state === "OPEN" ? result.head : `${result?.state ?? "pending"}:${at}`,
    kind: "pr",
    text: result === undefined ? `${name}: 状態を確認しています` : result.state === "unknown" ? `${name}: ${withReason("状態を確認できません", result.why)}` : `${name} がマージされていません`,
    url,
    check: checkOf(result),
    since: at,
  };
}

const rank = (item: AttentionItem) => ATTENTION_KINDS.indexOf(item.kind);
export const byPriority = (a: AttentionItem, b: AttentionItem) => rank(a) - rank(b) || b.since.localeCompare(a.since);
