import type { ExternalStoreAdapter } from "@assistant-ui/react";
import { useCallback, useMemo, useRef, useState } from "react";
import { api, connectionProblem } from "../lib/api.ts";
import { withReason } from "../../shared/reason.ts";
import type { DraftImage } from "../lib/attach.ts";
import { reasonText } from "../lib/format.ts";
import { navigate, paths } from "../lib/router.tsx";
import { useLatest } from "../lib/useLatest.ts";
import { drafts } from "../model/drafts.ts";
import { handoffs, NEW_CONVERSATION } from "../model/handoff.ts";
import { Outbox, retrying, type OutboxMessage } from "../model/outbox.ts";
import { messageState } from "../model/queries.ts";
import { placeMessages, queueItemOf } from "../model/sending.ts";
import type { FileRef, Item, Timeline } from "../model/timeline.ts";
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

function filesOf(message: NewMessage): FileRef[] {
  return (message.attachments ?? []).flatMap(({ name, content }) => content.flatMap((part) => (part.type === "file" ? [{ name, src: part.data }] : [])));
}

// messages は、会話に出す発言。すぐ渡る文は、記録が届く前から末尾に入る。
type Outgoing = { messages: Item[]; send: (message: NewMessage) => void; queue: QueueAdapter; queueActions: QueueActions };

// 文を送り、CoS に渡るまでの待ちの文を取り消すか、入力欄に戻す。
export function useOutgoing(id: string | undefined, timeline: Timeline, onActivity: () => void, screen: ChatScreen): Outgoing {
  const { conversationId, mounted, composer, giveBack, showProblem } = screen;
  const [unrecorded, setUnrecorded] = useState<readonly OutboxMessage[]>([]);
  const [carried] = useState(() => handoffs.sentTo(id ?? NEW_CONVERSATION));
  const sent = useMemo(() => [...carried, ...unrecorded], [carried, unrecorded]);
  const outgoing = useRef<readonly OutboxMessage[]>([]);
  // 送った画像は、記録に移った後も手元の物を出す。
  const [previews] = useState(() => new Map(carried.flatMap(({ messageId, images }) => (images ? [[messageId, images] as const] : []))));
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
  const failure = useRef<string>(undefined);
  const latest = useLatest({ timeline, onActivity });

  const [outbox] = useState(
    () =>
      new Outbox({
        createId: () => crypto.randomUUID(),
        send: async ({ messageId, text, images, files }) => {
          conversationId.current ??= (await api.createConversation()).id;
          await api.send(conversationId.current, messageId, text, images, files);
        },
        isRetryable: isUnreachable,
        isRecorded: (messageId) => messageState(latest.current.timeline, messageId) !== undefined,
        wait,
        onChange: (messages) => {
          for (const { messageId, images } of messages) if (images) previews.set(messageId, images);
          outgoing.current = messages;
          setUnrecorded(messages);
        },
        onDrained: () => {
          latest.current.onActivity();
          const created = conversationId.current;
          if (id !== undefined || created === undefined || !mounted.current) return;
          handoffs.leave(created, { draft: composer.current.read(), error: failure.current, sent: outgoing.current.filter((message) => message.delivered) });
          // 書きかけは出来た会話へ移すので、新しい会話の側には残さない。
          drafts.write(NEW_CONVERSATION, "");
          navigate(paths.conversation(created));
        },
        onFailed: (text, reason, images, files) => {
          failure.current = withReason("送信できませんでした", reasonText(reason));
          giveBack({ text, images: restored(images), files }, failure.current);
        },
      }),
  );

  const send = useCallback(
    (message: NewMessage) => {
      const text = textOf(message);
      const images = imagesOf(message);
      const files = filesOf(message);
      if (text === "" && images.length === 0 && files.length === 0) return;
      showProblem(undefined);
      failure.current = undefined;
      outbox.enqueue(text, images, files);
    },
    [outbox, showProblem],
  );

  const takeBack = useCallback(
    async (messageId: string, restore: boolean) => {
      const found = [...latest.current.timeline.queued, ...sent].find((message) => message.messageId === messageId);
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
          const loaded = await Promise.all([
            Promise.all((found.images ?? []).map((src) => api.data(src))),
            Promise.all((found.files ?? []).map(async ({ name, src }) => ({ name, src: await api.data(src) }))),
          ]).catch(() => undefined);
          const [images, files] = loaded ?? [[], []];
          giveBack({ text: found.text, images: restored(images), files }, loaded ? undefined : "添えた画像とファイルは読み直せなかったので、文だけを戻しました");
        }
      } catch (reason) {
        keep(withReason("取り消せませんでした", reasonText(reason)));
      }
    },
    [outbox, sent, giveBack, conversationId, latest, showProblem],
  );

  const { bubble, rows } = useMemo(() => placeMessages(timeline, sent), [timeline, sent]);
  const messages = useMemo(() => {
    const items = timeline.items.map((item) => {
      const kept = item.kind === "user" && item.messageId !== undefined ? previews.get(item.messageId) : undefined;
      return kept ? { ...item, previews: kept } : item;
    });
    return bubble ? [...items, bubble] : items;
  }, [timeline.items, bubble, previews]);
  const items = useMemo(() => rows.map(queueItemOf), [rows]);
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
  const queueActions = useMemo(
    () => ({ leaving, edit: (messageId: string) => void takeBack(messageId, true), sending: new Set(rows.flatMap((row) => (row.sending ? [row.messageId] : []))), previews }),
    [leaving, takeBack, rows, previews],
  );
  return { messages, send, queue, queueActions };
}
