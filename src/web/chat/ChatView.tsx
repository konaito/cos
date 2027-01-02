import { AssistantRuntimeProvider, useExternalStoreRuntime } from "@assistant-ui/react";
import { useEffect, useMemo } from "react";
import { createPortal } from "react-dom";
import { Thread, ThreadWelcome } from "@/components/assistant-ui/elements/thread.aui";
import type { AttentionItem } from "../../shared/attention.ts";
import type { BotSummary, ServerState } from "../../shared/protocol.ts";
import { Notice } from "../components/Notice.tsx";
import { useLocation } from "../lib/router.tsx";
import { conversationStatus, lastRun, retryTargetOf, rootJobs, runningJobsOf } from "../model/queries.ts";
import { convertItem } from "../model/thread.ts";
import type { Item } from "../model/timeline.ts";
import { useConversation } from "../model/useConversation.ts";
import { CommandsContext } from "./commandContext.ts";
import { ATTACHMENTS, composerOf } from "./composer.ts";
import { StopJobContext } from "./JobCard.tsx";
import { JobList } from "./JobList.tsx";
import { LimitBanner } from "./LimitBanner.tsx";
import { MESSAGE_PARTS } from "./messageParts.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { QueueActionsContext, QueuedMessages } from "./QueuedMessages.tsx";
import { RetryContext } from "./retryContext.ts";
import { BotRolesProvider, useBotRoles } from "./ReplyText.tsx";
import { CopyResumeCommand, JobSessionsContext, SessionNotice, useSessions } from "./SessionLink.tsx";
import { StopButton } from "./StopButton.tsx";
import { useAttaching } from "./useAttaching.ts";
import { useChatScreen } from "./useChatScreen.ts";
import { useCommands } from "./useCommands.ts";
import { useDraftKeeping } from "./useDraftKeeping.ts";
import { useMarkRead } from "./useMarkRead.ts";
import { useOutgoing } from "./useOutgoing.ts";
import { useRetry } from "./useRetry.ts";
import { useStopping } from "./useStopping.ts";
import { WaitingNote } from "./WaitingNote.tsx";

const NO_JOBS = {};

type ChatViewProps = {
  id: string | undefined;
  serverLimit: ServerState["limit"];
  // 返事の中の名前に役割を出すための、bot の一覧。
  bots: BotSummary[] | undefined;
  onActivity: () => void;
  // この会話の接続が切れているか。見出しの横に出すので、会話の中には出さない。
  onConnectionLost: (lost: boolean) => void;
  // bot の稼働を出す右のバー。
  botBar: { host: HTMLElement | null; report: (conversationId: string | undefined) => void };
  // この会話の未読。末尾が画面に出たら消して、onRead を呼ぶ。
  unread?: AttentionItem;
  onRead: () => void;
};

export function ChatView({ id, serverLimit, bots, onActivity, onConnectionLost, botBar, unread, onRead }: ChatViewProps) {
  const snapshot = useConversation(id);
  const botRoles = useBotRoles(bots);
  const { hash } = useLocation();
  const { timeline } = snapshot;
  useMarkRead(unread, timeline.finishedAt, onRead);
  const status = conversationStatus(timeline);
  const run = lastRun(timeline);
  const runningJobs = runningJobsOf(timeline);
  const screen = useChatScreen(id);
  const { problem } = screen;
  const commands = useCommands(timeline.commands, screen);
  const { sessions, reload } = useSessions(id, `${status} ${runningJobs} ${problem ?? ""}`);
  const link = sessions?.entrance;
  const blocked = link?.state === "missing" || link?.state === "unreadable";
  const { messages, send, queue, queueActions } = useOutgoing(id, timeline, onActivity, screen);
  const { stopReply, stopAll, stopJob } = useStopping(onActivity, screen);
  const { preparing, dropHandlers } = useAttaching(screen);
  const retrying = useRetry(queue.items.length > 0 ? undefined : retryTargetOf(messages), blocked || !snapshot.loaded, screen);

  const runtime = useExternalStoreRuntime<Item>({
    messages,
    convertMessage: convertItem,
    isRunning: status === "running",
    isDisabled: !snapshot.loaded,
    isSendDisabled: blocked || preparing,
    adapters: { attachments: ATTACHMENTS },
    queue,
    onNew: async (message) => send(message),
    onCancel: stopReply,
  });
  screen.composer.current = composerOf(runtime);
  const { startNew } = useDraftKeeping(id, snapshot.loaded, runtime, screen);

  useEffect(() => {
    if (status !== "idle") onActivity();
  }, [status, runningJobs, onActivity]);

  const lost = snapshot.connection === "lost";
  useEffect(() => {
    onConnectionLost(lost);
    return () => onConnectionLost(false);
  }, [lost, onConnectionLost]);

  const jobs = useMemo(() => rootJobs(timeline), [timeline]);
  const hasJobs = jobs.length > 0;
  const { report } = botBar;
  useEffect(() => {
    report(hasJobs ? id : undefined);
    return () => report(undefined);
  }, [id, hasJobs, report]);
  const focusedJob = hash.startsWith("#job-") ? hash.slice("#job-".length) : undefined;

  if (snapshot.missing) {
    return (
      <div className="mx-auto flex w-full max-w-[44rem] flex-col gap-2 px-6 py-10" data-page="conversation-missing" data-missing-conversation={id}>
        <h1 className="text-xl font-semibold">会話が見つかりません</h1>
        <p className="text-muted-foreground text-sm">左の一覧から選ぶか、新しい会話を始めてください。</p>
      </div>
    );
  }

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <QueueActionsContext value={queueActions}>
        <StopJobContext value={stopJob}>
          <RetryContext value={retrying}>
          <JobSessionsContext value={sessions?.jobs ?? NO_JOBS}>
            <BotRolesProvider value={botRoles}>
              <CommandsContext value={commands}>
              <Thread
                {...dropHandlers}
                data-conversation-id={id ?? ""}
                data-run-status={status}
                data-running-jobs={runningJobs}
                data-loaded={String(snapshot.loaded)}
                data-connection={snapshot.connection}
                data-session-state={link?.state}
                data-preparing={preparing}
                components={MESSAGE_PARTS}
                loading={!snapshot.loaded}
                loadingNote={<WaitingNote waiting={snapshot.waiting} filled={false} />}
                scrollToBottomOnInitialize
                welcome={<ThreadWelcome>何を進めますか？</ThreadWelcome>}
                composerQueue={<QueuedMessages />}
                composerActions={
                  <>
                    <ModelPicker />
                    {runningJobs > 0 && <StopButton label="全部止める" data-testid="stop-all" onStop={stopAll} />}
                    {status !== "running" && <CopyResumeCommand link={link} target="cos" />}
                  </>
                }
                composerHeader={
                  <div className="flex flex-col gap-2 empty:hidden">
                    {snapshot.loaded && !lost && <WaitingNote waiting={snapshot.waiting} filled />}
                    <LimitBanner serverLimit={serverLimit} run={run} />
                    <SessionNotice link={link} onStartNew={startNew} onReload={reload} />
                    {problem && !blocked && <Notice tone="error" role="alert" data-part="send-error" title={problem} />}
                  </div>
                }
              />
              </CommandsContext>
            </BotRolesProvider>
            {botBar.host && createPortal(<JobList jobs={jobs} focusedJobId={focusedJob} />, botBar.host)}
          </JobSessionsContext>
          </RetryContext>
        </StopJobContext>
      </QueueActionsContext>
    </AssistantRuntimeProvider>
  );
}
