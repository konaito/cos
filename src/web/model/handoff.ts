import type { DraftImage } from "../lib/attach.ts";
import { joinDraft } from "./outbox.ts";

// 入力欄に書きかけの物。
export type Draft = { text: string; images: DraftImage[] };
type Handoff = { draft: Draft; error?: string };

// 新しい会話の画面の、下書きと引き継ぎの置き場。
export const NEW_CONVERSATION = "";
export const EMPTY_DRAFT: Draft = { text: "", images: [] };

export const joinDrafts = (back: Draft, draft: Draft): Draft => ({ text: joinDraft(back.text, draft.text), images: [...back.images, ...draft.images] });

// 会話の画面は会話ごとに作り直される。離れている間に戻ってきた文と、新しい会話で続きを書いている文を、次に開いた画面へ渡す。
// 入力欄の文は drafts にも残り、渡された文はその前に足す。
const waiting = new Map<string, Handoff>();

export const handoffs = {
  leave(place: string, handoff: Handoff): void {
    waiting.set(place, handoff);
  },
  // 前に戻ってきた文があれば、その前に足す。
  giveBack(place: string, back: Draft, error?: string): void {
    waiting.set(place, { draft: joinDrafts(back, waiting.get(place)?.draft ?? EMPTY_DRAFT), error });
  },
  take(place: string): Handoff | undefined {
    const handoff = waiting.get(place);
    waiting.delete(place);
    return handoff;
  },
};
