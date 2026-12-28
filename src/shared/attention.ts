// 仕事が止まったのに次の手が打たれていない物。意味と消える条件は docs/states.md。

// 並び順がそのまま優先順位になる。
export const ATTENTION_KINDS = ["failed", "unshipped", "pr", "review"] as const;
export type AttentionKind = (typeof ATTENTION_KINDS)[number];

export type AttentionItem = {
  // 対応済みは key と fingerprint の組で覚える。中身が変わると fingerprint も変わり、また出る。
  key: string;
  fingerprint: string;
  kind: AttentionKind;
  conversationId: string;
  conversationTitle: string;
  text: string;
  jobId?: string;
  url?: string;
  // 確かめている途中か、確かめられなかった。問題なしとは扱わず、出したままにする。
  check?: "pending" | "unknown";
  since: string;
};

export type AttentionState = {
  items: AttentionItem[];
  // 全部の会話を合わせた数。waiting は、空きを待っている bot。
  running: { bots: number; replies: number; waiting: number };
};

// 新しく増えた分。並びと印を分けるだけで、古くなっても消さない。
export const FRESH_MS = 24 * 60 * 60_000;
export const isFresh = (item: AttentionItem, now = Date.now()) => now - Date.parse(item.since) < FRESH_MS;

export type AckRequest = { key: string; fingerprint: string };

export const ATTENTION_LABEL: Record<AttentionKind, string> = {
  failed: "失敗・中断",
  unshipped: "PR になっていない変更",
  pr: "未マージの PR",
  review: "確認待ち",
};
