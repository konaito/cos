import type { OutboxMessage } from "./outbox.ts";
import { conversationStatus, messageState } from "./queries.ts";
import type { QueuedMessage, Timeline, UserItem } from "./timeline.ts";

type QueueRow = QueuedMessage & { sending: boolean };
type Placed = { bubble?: UserItem; rows: QueueRow[] };

// 画面が送った文のうち、まだ CoS に渡っていない物の出し場所を決める。同じ文は1か所にだけ出す。
// すぐ渡るはずの文は、出るはずの会話の末尾に先に出す。返事や先の文を待つ文は、入力欄の上の待ちに出す。
export function placeMessages(timeline: Timeline, sent: readonly OutboxMessage[]): Placed {
  const open = sent.filter(({ messageId }) => {
    const state = messageState(timeline, messageId);
    return state === undefined || state === "queued";
  });
  const mine = new Set(open.map((message) => message.messageId));
  const ahead = conversationStatus(timeline) === "running" || timeline.queued.some((message) => !mine.has(message.messageId));
  const [first] = open;
  // 送り終わっても待ちのままなら、サーバーが渡すのを後回しにしているので、取り消せる待ちの側に出す。
  const next = !ahead && first && (!first.delivered || messageState(timeline, first.messageId) === undefined) ? first : undefined;
  const queued = timeline.queued.filter((message) => message.messageId !== next?.messageId);
  const unrecorded = open.filter((message) => message !== next && messageState(timeline, message.messageId) === undefined);
  return {
    bubble: next && {
      kind: "user",
      id: `sending-${next.messageId}`,
      seq: 0,
      at: new Date(0).toISOString(),
      text: next.text,
      messageId: next.messageId,
      ...(next.images ? { images: next.images } : {}),
      ...(next.files ? { files: next.files } : {}),
      sending: true,
    },
    rows: [...queued.map((message) => ({ ...message, sending: false })), ...unrecorded.map((message) => ({ ...message, sending: true }))],
  };
}

type QueueItem = { id: string; prompt: string; parts: { type: "text"; text: string }[] };

export function queueItemOf({ messageId, text, images, files }: QueuedMessage): QueueItem {
  const attached = [...(images ? [`画像${images.length}枚`] : []), ...(files ?? []).map(({ name }) => name)];
  const shown = attached.length > 0 ? `${text}（${attached.join("、")}）` : text;
  return { id: messageId, prompt: shown, parts: [{ type: "text", text: shown }] };
}
