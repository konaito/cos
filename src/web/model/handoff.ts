import type { DraftImage } from "../lib/attach.ts";
import type { FileRef } from "./timeline.ts";
import { joinDraft, type OutboxMessage } from "./outbox.ts";

// 入力欄に書きかけの物。
export type Draft = { text: string; images: DraftImage[]; files: FileRef[] };
// sent は、新しい会話で送り終えた文。出来た会話の画面は、記録が届くまでこれを出し続ける。
type Handoff = { draft: Draft; error?: string; sent?: readonly OutboxMessage[] };

// 新しい会話の画面の、下書きと引き継ぎの置き場。
export const NEW_CONVERSATION = "";
export const EMPTY_DRAFT: Draft = { text: "", images: [], files: [] };

export const joinDrafts = (back: Draft, draft: Draft): Draft => ({ text: joinDraft(back.text, draft.text), images: [...back.images, ...draft.images], files: [...back.files, ...draft.files] });

// 会話の画面は会話ごとに作り直される。離れている間に戻ってきた文と、新しい会話で続きを書いている文を、次に開いた画面へ渡す。
// 入力欄の文は drafts にも残り、渡された文はその前に足す。
const waiting = new Map<string, Handoff>();

export const handoffs = {
  leave(place: string, handoff: Handoff): void {
    waiting.set(place, handoff);
  },
  // 前に戻ってきた文があれば、その前に足す。
  giveBack(place: string, back: Draft, error?: string): void {
    const earlier = waiting.get(place);
    waiting.set(place, { ...earlier, draft: joinDrafts(back, earlier?.draft ?? EMPTY_DRAFT), error });
  },
  // 渡し先の画面がまだ受け取っていない文か画像かファイルがある。このページの中にしか無い。
  pending(): boolean {
    return [...waiting.values()].some(({ draft }) => draft.text !== "" || draft.images.length > 0 || draft.files.length > 0);
  },
  sentTo(place: string): readonly OutboxMessage[] {
    return waiting.get(place)?.sent ?? [];
  },
  take(place: string): Handoff | undefined {
    const handoff = waiting.get(place);
    waiting.delete(place);
    return handoff;
  },
};
