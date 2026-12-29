import { useEffect, useMemo, useSyncExternalStore } from "react";
import { ConversationStore, type ConversationSnapshot } from "./store.ts";
import { EMPTY_TIMELINE } from "./timeline.ts";

const KEPT_CONVERSATIONS = 20;

const DRAFT: ConversationSnapshot = { id: "", timeline: EMPTY_TIMELINE, connection: "open", loaded: true, missing: false, waiting: false };
const subscribeNothing = () => () => undefined;
const getDraft = () => DRAFT;

const kept = new Map<string, ConversationStore>();

// 離れた会話も残し、戻ったときは前の中身から続ける。
function storeOf(id: string): ConversationStore {
  const known = kept.get(id);
  const store = known && !known.getSnapshot().missing ? known : new ConversationStore(id);
  kept.delete(id);
  kept.set(id, store);
  if (kept.size > KEPT_CONVERSATIONS) kept.delete(kept.keys().next().value!);
  return store;
}

export function useConversation(id: string | undefined): ConversationSnapshot {
  const store = useMemo(() => (id === undefined ? undefined : storeOf(id)), [id]);
  useEffect(() => {
    if (!store) return;
    // 離れたページをブラウザが戻る操作のために残すと、EventSource の接続も残り、同じ宛先への上限（6本）を使い切る。
    const pause = () => store.stop();
    const resume = (event: PageTransitionEvent) => {
      if (event.persisted) store.start();
    };
    store.start();
    addEventListener("pagehide", pause);
    addEventListener("pageshow", resume);
    return () => {
      removeEventListener("pagehide", pause);
      removeEventListener("pageshow", resume);
      store.stop();
    };
  }, [store]);
  return useSyncExternalStore(store?.subscribe ?? subscribeNothing, store?.getSnapshot ?? getDraft);
}
