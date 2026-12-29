import type { AssistantRuntime } from "@assistant-ui/react";
import { useEffect, useState } from "react";
import type { DraftImage } from "../lib/attach.ts";
import { navigate, paths } from "../lib/router.tsx";
import { drafts } from "../model/drafts.ts";
import { handoffs, NEW_CONVERSATION } from "../model/handoff.ts";
import { joinDraft } from "../model/outbox.ts";
import type { ChatScreen } from "./useChatScreen.ts";

// 書きかけを残し、開いたときに、残した文と前の画面から渡された物を入力欄に戻す。
// runtime を作る hook より後に呼ぶ。先に呼ぶと、会話を読み終えたことが入力欄に伝わる前に画像を添えて、落とされる。
export function useDraftKeeping(id: string | undefined, loaded: boolean, runtime: AssistantRuntime, screen: ChatScreen): { startNew: () => void } {
  const { mounted, composer, showProblem } = screen;
  // 画面を作った直後の入力欄は、添えた画像を落とす。会話を読み終えてから添える。
  const [arriving, setArriving] = useState<readonly DraftImage[]>([]);
  useEffect(() => {
    if (!loaded || arriving.length === 0) return;
    arriving.forEach((image) => composer.current.attach(image));
    setArriving([]);
  }, [loaded, arriving, composer]);

  useEffect(() => {
    mounted.current = true;
    const place = id ?? NEW_CONVERSATION;
    drafts.prune();
    let saved = drafts.read(place);
    const handoff = handoffs.take(place);
    const text = joinDraft(handoff?.draft.text ?? "", saved);
    if (text !== "") composer.current.write({ text, images: [] });
    if (handoff) {
      setArriving(handoff.draft.images);
      showProblem(handoff.error);
    }
    const input = runtime.thread.composer;
    const save = () => {
      const next = input.getState().text;
      // 文が変わらない知らせでは、期限を延ばさない。
      if (next === saved) return;
      saved = next;
      drafts.write(place, next);
    };
    save();
    const unsubscribe = input.subscribe(save);
    return () => {
      mounted.current = false;
      unsubscribe();
    };
  }, [id, runtime, mounted, composer, showProblem]);

  const startNew = () => {
    handoffs.leave(NEW_CONVERSATION, { draft: composer.current.read() });
    // 書きかけは新しい会話へ移すので、この会話の側には残さない。
    if (id !== undefined) drafts.write(id, "");
    navigate(paths.home);
  };
  return { startNew };
}
