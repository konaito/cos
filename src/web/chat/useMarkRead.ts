import { useEffect } from "react";
import type { AttentionItem } from "../../shared/attention.ts";
import { api } from "../lib/api.ts";
import { useLatest } from "../lib/useLatest.ts";

// 持ち主が末尾を見たら、その会話の未読（対応待ちの review）を消す。条件は docs/states.md の「既読」。
// スクロール、タブの切り替え、上に重なる物の開け閉めは、まとめて間を空けて見て、2回続けて見えていたら読んだとする。
export const LOOK_MS = 500;

type Box = { top: number; bottom: number; left: number; right: number };
type Part = { getBoundingClientRect(): Box; contains(other: never): boolean };
export type Screen = {
  visibilityState: string;
  querySelector(selector: string): Part | null;
  elementFromPoint(x: number, y: number): unknown;
};

// 会話の最後の発言の下端が、入力欄の帯より上に出ていて、何にも隠れていない。
export function endOnScreen(screen: Screen, conversationId: string): boolean {
  if (screen.visibilityState !== "visible") return false;
  const root = `[data-conversation-id="${conversationId}"]`;
  const view = screen.querySelector(`${root} [data-slot="aui_thread-viewport"]`);
  const messages = screen.querySelector(`${root} [data-slot="aui_message-group"]`);
  const footer = screen.querySelector(`${root} .aui-thread-viewport-footer`);
  if (!view || !messages || !footer) return false;
  const box = messages.getBoundingClientRect();
  const y = box.bottom - 4;
  if (box.bottom <= box.top || y < view.getBoundingClientRect().top || y >= footer.getBoundingClientRect().top) return false;
  // シートや重ねたアクティビティが端に掛かっていれば、隠れているとする。中央は「一番下へ移動」のボタンが掛かるので見ない。
  return [box.left + 4, box.right - 4].every((x) => {
    const hit = screen.elementFromPoint(x, y);
    return hit !== null && messages.contains(hit as never);
  });
}

// 未読の元の完了を画面が受け取っていなければ、古い中身を見ているので消さない。
export function hasRead(screen: Screen, unread: AttentionItem, finishedAt: readonly string[]): boolean {
  return finishedAt.includes(unread.fingerprint) && endOnScreen(screen, unread.conversationId);
}

export function useMarkRead(unread: AttentionItem | undefined, finishedAt: readonly string[], onRead: () => void): void {
  const latest = useLatest({ unread, finishedAt, onRead });
  const fingerprint = unread?.fingerprint;

  useEffect(() => {
    if (fingerprint === undefined) return;
    let seen = false;
    let sending = false;
    const timer = setInterval(() => {
      const { unread, finishedAt, onRead } = latest.current;
      const now = unread !== undefined && hasRead(document, unread, finishedAt);
      const twice = seen && now;
      seen = now;
      if (!twice || sending) return;
      sending = true;
      // 保存できなければ未読のまま残り、次に見たときにまた送る。
      api
        .ack({ key: unread!.key, fingerprint: unread!.fingerprint })
        .then(onRead, () => undefined)
        .finally(() => (sending = false));
    }, LOOK_MS);
    return () => clearInterval(timer);
  }, [fingerprint, latest]);
}
