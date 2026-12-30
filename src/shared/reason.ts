// かっこの中に文やかっこが入らないように、そういう理由は句点で区切って続ける。
const SENTENCE = /[（、。]|(です|ます|ません|ました|でした|ください)([:：] |$)/;

export function withReason(failure: string, reason: string, limit = Number.POSITIVE_INFINITY): string {
  if (!reason.trim()) return failure;
  const shown = reason.length > limit ? `${reason.slice(0, limit)}…` : reason;
  if (!SENTENCE.test(reason)) return `${failure}（${shown}）`;
  return `${failure}。${shown}${/[。.!?！？…]$/.test(shown) ? "" : "。"}`;
}
