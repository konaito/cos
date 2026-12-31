import { useEffect, useRef, useState } from "react";
import { withReason } from "../../shared/reason.ts";
import { api, connectionProblem } from "../lib/api.ts";
import { reasonText } from "../lib/format.ts";
import { retrying } from "../model/outbox.ts";
import { open } from "./bridge.ts";
import { NEW_ROW } from "./model.ts";

type Pending = { target: string; text: string; messageId: string; conversationId?: string };

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const isUnreachable = (reason: unknown) => connectionProblem(reason) === "unreachable";

export function useLaunch(onSent: () => void) {
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string>();
  // 失敗した送信を同じ宛先と同じ ID で送り直して、2通や空の会話を作らない。
  const pending = useRef<Pending>(undefined);
  const busy = useRef(false);

  useEffect(() => {
    if (!sending) return;
    const hold = (event: Event) => event.preventDefault();
    addEventListener("beforeunload", hold);
    return () => removeEventListener("beforeunload", hold);
  }, [sending]);

  const launch = async (target: string, text: string) => {
    if (busy.current) return;
    busy.current = true;
    setSending(true);
    setFailure(undefined);
    const same = pending.current?.target === target && pending.current.text === text;
    const message = same ? pending.current! : { target, text, messageId: crypto.randomUUID(), conversationId: target === NEW_ROW ? undefined : target };
    pending.current = message;
    try {
      message.conversationId ??= (await retrying(api.createConversation, isUnreachable, wait)).id;
      await retrying(() => api.send(message.conversationId!, message.messageId, text), isUnreachable, wait);
      pending.current = undefined;
      onSent();
      open(message.conversationId);
    } catch (reason) {
      setFailure(withReason("送信できませんでした", reasonText(reason)));
    } finally {
      busy.current = false;
      setSending(false);
    }
  };

  return { sending, failure, launch, clearFailure: () => setFailure(undefined) };
}
