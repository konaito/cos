import type { ExternalStoreAdapter } from "@assistant-ui/react";
import { useCallback, useMemo, useRef, useState } from "react";
import { api, connectionProblem } from "../lib/api.ts";
import type { DraftImage } from "../lib/attach.ts";
import { reasonText } from "../lib/format.ts";
import { navigate, paths } from "../lib/router.tsx";
import { useLatest } from "../lib/useLatest.ts";
import { drafts } from "../model/drafts.ts";
import { handoffs, NEW_CONVERSATION } from "../model/handoff.ts";
import { Outbox, retrying } from "../model/outbox.ts";
import { messageState } from "../model/queries.ts";
import { queueItemsOf } from "../model/thread.ts";
import type { Item, QueuedMessage, Timeline } from "../model/timeline.ts";
import type { QueueActions } from "./QueuedMessages.tsx";
import type { ChatScreen } from "./useChatScreen.ts";

type QueueAdapter = NonNullable<ExternalStoreAdapter<Item>["queue"]>;
type NewMessage = Parameters<QueueAdapter["enqueue"]>[0];

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const isUnreachable = (reason: unknown) => connectionProblem(reason) === "unreachable";
const restored = (images: string[]): DraftImage[] => images.map((src) => ({ name: "画像", src }));

function textOf(message: NewMessage): string {
  return message.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("")
    .trim();
}

function imagesOf(message: NewMessage): string[] {
  return (message.attachments ?? []).flatMap((attachment) => attachment.content.flatMap((part) => (part.type === "image" ? [part.image] : [])));
}

type Outgoing = { send: (message: NewMessage) => void; queue: QueueAdapter; queueActions: QueueActions };

// 文を送り、CoS に渡るまでの待ちの文を取り消すか、入力欄に戻す。
export function useOutgoing(id: string | undefined, timeline: Timeline, onActivity: () => void, screen: ChatScreen): Outgoing {
  const { conversationId, mounted, composer, giveBack, showProblem } = screen;
  const [unrecorded, setUnrecorded] = useState<readonly QueuedMessage[]>([]);
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
  const failure = useRef<string>(undefined);
  const latest = useLatest({ timeline, onActivity });

  const [outbox] = useState(
    () =>
      new Outbox({
        createId: () => crypto.randomUUID(),
        send: async ({ messageId, text, images }) => {
          conversationId.current ??= (await api.createConversation()).id;
          await api.send(conversationId.current, messageId, text, images);
        },
        isRetryable: isUnreachable,
        isRecorded: (messageId) => messageState(latest.current.timeline, messageId) !== undefined,
        wait,
        onChange: setUnrecorded,
        onDrained: () => {
          latest.current.onActivity();
          const created = conversationId.current;
          if (id !== undefined || created === undefined || !mounted.current) return;
          handoffs.leave(created, { draft: composer.current.read(), error: failure.current });
          // 書きかけは出来た会話へ移すので、新しい会話の側には残さない。
          drafts.write(NEW_CONVERSATION, "");
          navigate(paths.conversation(created));
        },
        onFailed: (text, reason, images) => {
          failure.current = `送信できませんでした（${reasonText(reason)}）`;
          giveBack({ text, images: restored(images) }, failure.current);
        },
      }),
  );

  const send = useCallback(
    (message: NewMessage) => {
      const text = textOf(message);
      const images = imagesOf(message);
      if (text === "" && images.length === 0) return;
      showProblem(undefined);
      failure.current = undefined;
      outbox.enqueue(text, images);
    },
    [outbox, showProblem],
  );

  const takeBack = useCallback(
    async (messageId: string, restore: boolean) => {
      const found = [...latest.current.timeline.queued, ...unrecorded].find((message) => message.messageId === messageId);
      if (found === undefined) return;
      showProblem(undefined);
      setLeaving((ids) => new Set(ids).add(messageId));
      const keep = (error: string) => {
        showProblem(error);
        setLeaving((ids) => new Set([...ids].filter((other) => other !== messageId)));
      };
      try {
        const target = () => conversationId.current;
        const canceled =
          (await outbox.withdraw(messageId)) ||
          (target() !== undefined && (await retrying(() => api.cancelMessage(target()!, messageId), isUnreachable, wait))) ||
          messageState(latest.current.timeline, messageId) === "canceled";
        if (!canceled) keep("この文は、もうCoSに渡っています");
        else if (restore) {
          const images = await Promise.all((found.images ?? []).map((src) => api.image(src))).catch(() => undefined);
          giveBack({ text: found.text, images: restored(images ?? []) }, images ? undefined : "画像は読み直せなかったので、文だけを戻しました");
        }
      } catch (reason) {
        keep(`取り消せませんでした（${reasonText(reason)}）`);
      }
    },
    [outbox, unrecorded, giveBack, conversationId, latest, showProblem],
  );

  const items = useMemo(() => queueItemsOf(timeline, unrecorded), [timeline, unrecorded]);
  const queue = useMemo<QueueAdapter>(
    () => ({
      items,
      steerItems: [],
      enqueue: send,
      steer: send,
      move: () => undefined,
      edit: () => undefined,
      remove: (messageId) => void takeBack(messageId, false),
    }),
    [items, send, takeBack],
  );
  const queueActions = useMemo(() => ({ leaving, edit: (messageId: string) => void takeBack(messageId, true) }), [leaving, takeBack]);
  return { send, queue, queueActions };
}
