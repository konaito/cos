"use client";

import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { FileRef } from "../../../model/timeline.ts";
import {
  ActionBarPrimitive,
  AttachmentPrimitive,
  AuiIf,
  ComposerPrimitive,
  groupPartByType,
  MessagePrimitive,
  ThreadPrimitive,
  type ToolCallMessagePartComponent,
  useAuiEvent,
  useAuiState,
  useThreadViewport,
} from "@assistant-ui/react";
import { ArrowDownIcon, ArrowUpIcon, CheckIcon, CopyIcon, FileTextIcon, SquareIcon, XIcon } from "lucide-react";
import { createContext, useContext, type ComponentProps, type ComponentType, type FC, type ReactNode } from "react";

export type ThreadComponents = {
  ToolCall: ToolCallMessagePartComponent;
  MessageStatus: ComponentType;
  // CoS の返事の本文。
  Text: ComponentType;
  MessageMeta: ComponentType;
};

const ThreadComponentsContext = createContext<ThreadComponents | undefined>(undefined);

const useThreadComponents = (): ThreadComponents => {
  const components = useContext(ThreadComponentsContext);
  if (!components) throw new Error("Thread の外では使えない");
  return components;
};

const messageGroupBy = groupPartByType({
  "tool-call": ["group-tool"],
  "standalone-tool-call": [],
});

// 狭い画面で重ねるアクティビティが、入力欄のある下の帯にかからない高さを決められるようにする。
const publishFooterHeight = (footer: HTMLElement | null) => {
  if (!footer) return;
  const { style } = document.documentElement;
  const observer = new ResizeObserver(() => style.setProperty("--composer-footer-height", `${footer.offsetHeight}px`));
  observer.observe(footer, { box: "border-box" });
  return () => {
    observer.disconnect();
    style.removeProperty("--composer-footer-height");
  };
};

const ThreadHistorySkeleton: FC<{ note: ReactNode }> = ({ note }) => (
  <div
    data-slot="aui_thread-history-skeleton"
    role="status"
    className="animate-in fade-in fill-mode-both flex flex-col gap-y-6 [animation-delay:150ms] [animation-duration:200ms]"
  >
    <span className="sr-only">会話を読み込んでいます</span>
    <Skeleton className="ml-auto h-9 w-2/5 rounded-xl motion-reduce:animate-none" />
    <div className="flex flex-col gap-y-2">
      <Skeleton className="h-4 w-11/12 motion-reduce:animate-none" />
      <Skeleton className="h-4 w-4/5 motion-reduce:animate-none" />
      <Skeleton className="h-4 w-3/5 motion-reduce:animate-none" />
    </div>
    {note}
  </div>
);

export type ThreadProps = Omit<ComponentProps<typeof ThreadPrimitive.Root>, "children"> & {
  components: ThreadComponents;
  loading: boolean;
  loadingNote: ReactNode;
  scrollToBottomOnInitialize: boolean;
  welcome: ReactNode;
  composerHeader: ReactNode;
  composerQueue: ReactNode;
  composerActions: ReactNode;
};

export const Thread: FC<ThreadProps> = ({
  components,
  loading,
  loadingNote,
  scrollToBottomOnInitialize,
  welcome,
  composerHeader,
  composerQueue,
  composerActions,
  className,
  ...props
}) => {
  const hasNoMessages = useAuiState((s) => s.thread.messages.length === 0);
  const isEmpty = hasNoMessages && !loading;

  return (
    <ThreadComponentsContext.Provider value={components}>
      <ThreadPrimitive.Root
        className={cn("aui-root aui-thread-root bg-background @container flex h-full flex-col", className)}
        style={{
          ["--thread-max-width" as string]: "44rem",
          ["--composer-bg" as string]: "var(--background)",
          ["--composer-radius" as string]: "var(--radius-xl)",
          ["--composer-padding" as string]: "8px",
        }}
        {...props}
      >
        <ThreadPrimitive.Viewport
          turnAnchor="bottom"
          // 末尾にいる読み手だけを追う。bot の報告などで返事が始まっても、上を読んでいる位置は動かさない。
          scrollToBottomOnRunStart={false}
          scrollToBottomOnInitialize={scrollToBottomOnInitialize}
          data-slot="aui_thread-viewport"
          className="relative flex flex-1 flex-col overflow-x-auto overflow-y-scroll scroll-smooth"
        >
          <div
            className={cn(
              "mx-auto flex w-full max-w-(--thread-max-width) flex-1 flex-col px-4 pt-4",
              isEmpty && "justify-center",
            )}
          >
            {isEmpty && welcome}
            {hasNoMessages && loading && <ThreadHistorySkeleton note={loadingNote} />}

            <div data-slot="aui_message-group" className="mb-14 flex flex-col gap-y-6 empty:hidden">
              <ThreadPrimitive.Messages>{() => <ThreadMessage />}</ThreadPrimitive.Messages>
            </div>

            {/* ViewportFooter は使わない。使うと、入力欄の高さぶん上を読んでいても末尾にいる扱いになる。 */}
            <div
              ref={publishFooterHeight}
              className={cn(
                "aui-thread-viewport-footer bg-background flex flex-col gap-4 overflow-visible pb-4 md:pb-6",
                !isEmpty && "sticky bottom-0 mt-auto rounded-t-(--composer-radius)",
              )}
            >
              <ThreadScrollToBottom />
              {composerHeader}
              <Composer queue={composerQueue} actions={composerActions} />
            </div>
            <ScrollToBottomOnSend />
          </div>
        </ThreadPrimitive.Viewport>
      </ThreadPrimitive.Root>
    </ThreadComponentsContext.Provider>
  );
};

// 発言に content-visibility: auto を付けない。画面の外の高さが仮の値になり、会話を開いたときの末尾への移動が途中で止まる。
const ThreadMessage: FC = () => {
  const role = useAuiState((s) => s.message.role);
  return role === "user" ? <UserMessage /> : <AssistantMessage />;
};

// 自分が送ったら、上を読んでいても末尾へ移る。
const ScrollToBottomOnSend: FC = () => {
  const scrollToBottom = useThreadViewport((s) => s.scrollToBottom);
  useAuiEvent("composer.send", () => scrollToBottom({ behavior: "instant" }));
  return null;
};

const ThreadScrollToBottom: FC = () => {
  return (
    <ThreadPrimitive.ScrollToBottom asChild>
      <TooltipIconButton
        tooltip="一番下へ移動"
        variant="outline"
        className="aui-thread-scroll-to-bottom border-border-subtle hover:bg-[color-mix(in_oklab,var(--foreground)_8%,var(--background))] absolute -top-10 z-10 size-8 self-center rounded-full shadow-sm after:absolute after:-inset-[5px] disabled:invisible"
      >
        <ArrowDownIcon />
      </TooltipIconButton>
    </ThreadPrimitive.ScrollToBottom>
  );
};

export const ThreadWelcome: FC<{ children: ReactNode }> = ({ children }) => {
  return (
    <div className="aui-thread-welcome-root mb-6 flex flex-col px-2">
      <h1 className="aui-thread-welcome-message-inner fade-in slide-in-from-bottom-1 animate-in fill-mode-both text-xl font-semibold duration-200 motion-reduce:animate-none">
        {children}
      </h1>
    </div>
  );
};

const Composer: FC<{ queue: ReactNode; actions: ReactNode }> = ({ queue, actions }) => {
  return (
    <ComposerPrimitive.Root className="aui-composer-root relative flex w-full flex-col">
      <div
        data-slot="aui_composer-shell"
        className="border-border-subtle has-[textarea:focus-visible]:border-field-focus flex w-full cursor-text flex-col gap-2 rounded-(--composer-radius) border bg-(--composer-bg) p-(--composer-padding) transition-[border-color]"
      >
        {queue}
        <div data-part="composer-images" className="flex flex-wrap gap-2 px-1 empty:hidden">
          <ComposerPrimitive.Attachments>{() => <ComposerAttachment />}</ComposerPrimitive.Attachments>
        </div>
        <ComposerPrimitive.Input
          placeholder="CoSに頼むことを入力"
          className="aui-composer-input caret-foreground placeholder:text-muted-foreground max-h-48 min-h-10 w-full resize-none bg-transparent px-2.5 py-1 text-base leading-6 outline-none"
          rows={1}
          autoFocus
          submitMode="enter"
          enterKeyHint="send"
          aria-label="CoSへの依頼"
          data-testid="composer-input"
          // 貼り付けは画面の側で受ける。元の受け口は、文字と画像の両方がある貼り付けで文字を落とす。
          addAttachmentOnPaste={false}
        />
        <ComposerAction actions={actions} />
      </div>
    </ComposerPrimitive.Root>
  );
};

const ComposerAttachment: FC = () => {
  const name = useAuiState((s) => s.attachment.name);
  const src = useAuiState((s) => s.attachment.content?.find((part) => part.type === "image")?.image);
  if (src === undefined) return <ComposerFile name={name} />;
  return (
    <AttachmentPrimitive.Root className="relative">
      <img src={src} alt={name} title={name} className="size-16 rounded-lg border object-cover" />
      <AttachmentPrimitive.Remove asChild>
        <Button type="button" variant="outline" size="icon" className="absolute -top-1.5 -right-1.5 size-5 rounded-full" aria-label={`${name}を外す`} data-testid="remove-image">
          <XIcon className="size-3" />
        </Button>
      </AttachmentPrimitive.Remove>
    </AttachmentPrimitive.Root>
  );
};

const FileChip: FC<{ name: string; children?: ReactNode }> = ({ name, children }) => (
  <span className="bg-muted text-foreground flex max-w-60 items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-sm" title={name}>
    <FileTextIcon className="size-4 shrink-0" />
    <span data-part="file-name" className="truncate">
      {name}
    </span>
    {children}
  </span>
);

const ComposerFile: FC<{ name: string }> = ({ name }) => (
  <AttachmentPrimitive.Root data-part="composer-file">
    <FileChip name={name}>
      <AttachmentPrimitive.Remove asChild>
        <Button type="button" variant="ghost" size="icon" className="size-5 shrink-0 rounded-full" aria-label={`${name}を外す`} data-testid="remove-file">
          <XIcon className="size-3" />
        </Button>
      </AttachmentPrimitive.Remove>
    </FileChip>
  </AttachmentPrimitive.Root>
);

const ComposerAction: FC<{ actions: ReactNode }> = ({ actions }) => {
  return (
    <div className="aui-composer-action-wrapper @container relative flex flex-wrap items-center gap-2">
      {actions}
      <span className="flex-1 @max-[31rem]:-ms-2" />
      <AuiIf condition={(s) => s.composer.canCancel}>
        <ComposerPrimitive.Cancel asChild>
          <Button
            type="button"
            variant="default"
            size="icon"
            className="aui-composer-cancel size-7"
            aria-label="停止"
            title="停止"
            data-testid="stop"
          >
            <SquareIcon className="aui-composer-cancel-icon size-3.5 fill-current" />
          </Button>
        </ComposerPrimitive.Cancel>
      </AuiIf>
      <ComposerPrimitive.Send asChild>
        <TooltipIconButton
          tooltip="送信"
          side="bottom"
          type="button"
          variant="default"
          size="icon"
          className="aui-composer-send size-7"
          aria-label="送信"
          data-testid="composer-send"
        >
          <ArrowUpIcon className="aui-composer-send-icon size-4" />
        </TooltipIconButton>
      </ComposerPrimitive.Send>
    </div>
  );
};

const AssistantMessage: FC = () => {
  const { ToolCall, MessageStatus, MessageMeta, Text } = useThreadComponents();

  return (
    <MessagePrimitive.Root
      data-slot="aui_assistant-message-root"
      data-role="assistant"
      // 返事の終わりは、メタ情報の行が無くても分かるように、下を広く空ける。
      className="relative not-last:mb-4"
    >
      <div
        data-slot="aui_assistant-message-content"
        className="text-foreground flex flex-col gap-4 px-2 leading-relaxed wrap-break-word"
      >
        <MessagePrimitive.GroupedParts groupBy={messageGroupBy}>
          {({ part, children }) => {
            switch (part.type) {
              case "group-tool":
                return <div className="flex flex-col gap-2 empty:hidden">{children}</div>;
              case "text":
                return <Text />;
              case "tool-call":
                return <ToolCall {...part} />;
              default:
                return null;
            }
          }}
        </MessagePrimitive.GroupedParts>
        <MessageStatus />
      </div>

      <div data-slot="aui_assistant-message-footer" className="ms-2 flex min-h-7.5 items-center gap-2 pt-1.5">
        <AssistantActionBar />
        <MessageMeta />
      </div>
    </MessagePrimitive.Root>
  );
};

const AssistantActionBar: FC = () => {
  return (
    <ActionBarPrimitive.Root
      hideWhenRunning
      className="aui-assistant-action-bar-root text-muted-foreground -ms-1 flex gap-1"
    >
      <ActionBarPrimitive.Copy asChild>
        <TooltipIconButton tooltip="コピー" className="disabled:hidden">
          <AuiIf condition={(s) => s.message.isCopied}>
            <CheckIcon className="animate-in zoom-in-50 fade-in duration-200 ease-out motion-reduce:animate-none" />
          </AuiIf>
          <AuiIf condition={(s) => !s.message.isCopied}>
            <CopyIcon />
          </AuiIf>
        </TooltipIconButton>
      </ActionBarPrimitive.Copy>
    </ActionBarPrimitive.Root>
  );
};

const UserText: FC<{ text: string }> = ({ text }) => <p className="whitespace-pre-wrap">{text}</p>;

const UserMessage: FC = () => {
  const { images, previews, files, sending } = useAuiState((s) => s.message.metadata.custom as { images?: string[]; previews?: string[]; files?: FileRef[]; sending?: true });
  return (
    <MessagePrimitive.Root
      data-slot="aui_user-message-root"
      className="relative grid auto-rows-auto grid-cols-[minmax(72px,1fr)_auto] content-start gap-y-2 px-2 [&:where(>*)]:col-start-2"
      data-role="user"
      data-sending={sending}
    >
      {images && (
        <div data-part="user-images" className={cn("col-start-2 flex flex-wrap justify-end gap-2", sending && "opacity-70")}>
          {images.map((src, index) => (
            // 送った画面は手元の控えを出し続ける。サーバーから読み直すと、その間だけ画像が消える。
            <a key={index} href={sending ? undefined : src} target="_blank" rel="noreferrer">
              <img src={previews?.[index] ?? src} alt={`添えた画像${index + 1}`} className="max-h-60 max-w-60 rounded-lg border object-contain" />
            </a>
          ))}
        </div>
      )}
      {files && (
        <div data-part="user-files" className={cn("col-start-2 flex flex-wrap justify-end gap-2", sending && "opacity-70")}>
          {files.map(({ name }, index) => (
            <FileChip key={index} name={name} />
          ))}
        </div>
      )}
      <div className={cn("aui-user-message-content-wrapper relative col-start-2 min-w-0", sending && "opacity-70")}>
        <div className="aui-user-message-content peer bg-muted text-foreground rounded-(--composer-radius) px-4 py-2 wrap-break-word empty:hidden">
          <MessagePrimitive.Parts components={{ Text: UserText }} />
        </div>
      </div>
      {/* 消えても下が動かないよう、発言の間の余白に重ねる。 */}
      {sending && (
        <span role="status" data-part="sending" className="text-muted-foreground absolute top-full right-2 mt-0.5 text-xs">
          送信中
        </span>
      )}
    </MessagePrimitive.Root>
  );
};
