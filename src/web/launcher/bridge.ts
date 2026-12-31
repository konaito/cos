import { paths } from "../lib/router.tsx";

export const SHOWN_EVENT = "cos:launcher-shown";
export const HIDDEN_EVENT = "cos:launcher-hidden";

type Message = { type: "close" } | { type: "open"; path: string } | { type: "height"; height: number };
type Native = { webkit?: { messageHandlers?: { cosLauncher?: { postMessage: (message: Message) => void } } } };

const native = () => (window as Native).webkit?.messageHandlers?.cosLauncher;

export const close = () => native()?.postMessage({ type: "close" });
export const reportHeight = (height: number) => native()?.postMessage({ type: "height", height });

// アプリの外（ブラウザで開いたとき）は、同じ窓で移る。
export function open(conversationId: string | undefined): void {
  const path = conversationId === undefined ? paths.home : paths.conversation(conversationId);
  const bridge = native();
  if (bridge) bridge.postMessage({ type: "open", path });
  else window.location.assign(path);
}
