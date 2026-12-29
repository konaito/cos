import { useCallback, useRef, useState, type RefObject } from "react";
import { handoffs, joinDrafts, type Draft } from "../model/handoff.ts";
import { NO_COMPOSER, type Composer } from "./composer.ts";

// 会話の画面の、送信、停止、添付、下書きが共に使う物。
export type ChatScreen = {
  // 新しい会話では、最初の送信で会話が出来るまで undefined。
  conversationId: RefObject<string | undefined>;
  mounted: RefObject<boolean>;
  composer: RefObject<Composer>;
  // 送れなかった文と取り消した文を入力欄に戻す。画面を離れていれば、次に開いた画面へ渡す。
  giveBack: (back: Draft, error?: string) => void;
  problem: string | undefined;
  showProblem: (problem: string | undefined) => void;
};

export function useChatScreen(id: string | undefined): ChatScreen {
  const [problem, showProblem] = useState<string>();
  const conversationId = useRef(id);
  const mounted = useRef(false);
  const composer = useRef(NO_COMPOSER);
  const giveBack = useCallback((back: Draft, error?: string) => {
    if (mounted.current) {
      composer.current.write(joinDrafts(back, composer.current.read()));
      showProblem(error);
      return;
    }
    if (conversationId.current !== undefined) handoffs.giveBack(conversationId.current, back, error);
  }, []);
  return { conversationId, mounted, composer, giveBack, problem, showProblem };
}
