import { AssistantRuntimeProvider, useAuiState, useExternalStoreRuntime, type ExternalStoreAdapter } from "@assistant-ui/react";
import { ChevronRightIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Thread, ThreadWelcome, type ThreadComponents } from "@/components/assistant-ui/elements/thread.aui";
import type { BotSummary, ServerState } from "../../shared/protocol.ts";
import { Notice } from "../components/Notice.tsx";
import { api, connectionProblem } from "../lib/api.ts";
import { Link, navigate, paths, useLocation } from "../lib/router.tsx";
import { joinDraft, Outbox, retrying } from "../model/outbox.ts";
import { useConversation } from "../model/store.ts";
import { convertItem, type DelegateArtifact, type RunMeta as RunMetaData, type ToolArtifact } from "../model/thread.ts";
import { conversationStatus, lastRun, messageState, runningJobsOf, type Item, type QueuedMessage, type RunItem } from "../model/timeline.ts";
import { JobCard, StopJobContext, ToolStepView } from "./JobCard.tsx";
import { LimitBanner } from "./LimitBanner.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { QueueActionsContext, QueuedMessages } from "./QueuedMessages.tsx";
import { RunActivity, RunMeta, RunNotice } from "./RunFooter.tsx";
import { CopyResumeCommand, JobSessionsContext, SessionNotice, useSessions } from "./SessionLink.tsx";
import { StopButton } from "./StopButton.tsx";

type QueueAdapter = NonNullable<ExternalStoreAdapter<Item>["queue"]>;
type NewMessage = Parameters<QueueAdapter["enqueue"]>[0];
type Handoff = { draft: string; error?: string };

// 会話の画面は会話ごとに作り直される。離れている間に戻ってきた文と、新しい会話で続きを書いている文を、次に開いた画面へ渡す。
const handoffs = new Map<string, Handoff>();
const NEW_CONVERSATION = "";
const NO_JOBS = {};

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const isUnreachable = (reason: unknown) => connectionProblem(reason) === "unreachable";
const reasonText = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

function textOf(message: NewMessage): string {
  return message.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("")
    .trim();
}

function useRun(): RunItem | undefined {
  return useAuiState((s) => (s.message.metadata.custom as Partial<RunMetaData>).run);
}

function ToolPart({ artifact }: { artifact?: unknown }) {
  const data = artifact as DelegateArtifact | ToolArtifact | undefined;
  if (data?.kind === "job") return <JobCard job={data.job} />;
  if (data?.kind === "tool") return <ToolStepView step={data.step} running={data.step.output === undefined && !data.step.abandoned} />;
  return null;
}

function MessageStatus() {
  const run = useRun();
  if (!run) return null;
  return (
    <>
      <RunActivity run={run} />
      <RunNotice run={run} />
    </>
  );
}

function MessageMeta() {
  const run = useRun();
  return run ? <RunMeta run={run} /> : null;
}

const COMPONENTS: ThreadComponents = { ToolCall: ToolPart, MessageStatus, MessageMeta };

function WelcomeBots({ bots }: { bots: BotSummary[] | undefined }) {
  const callable = (bots ?? []).filter((bot) => bot.loadable && !bot.entrance);
  if (callable.length === 0) return null;
  return (
    <details data-part="welcome-bots" className="group/bots text-muted-foreground text-xs">
      <summary className="hover:text-foreground/90 focus-visible:ring-ring/50 flex w-fit cursor-pointer list-none items-center gap-1 rounded-md px-2 py-1 transition-colors outline-none focus-visible:ring-1">
        <ChevronRightIcon
          aria-hidden
          className="size-3 shrink-0 opacity-60 transition-transform duration-200 group-open/bots:rotate-90 motion-reduce:transition-none"
        />
        botの一覧
      </summary>
      <ul className="pt-1">
        {callable.map((bot) => (
          <li key={bot.name} data-welcome-bot={bot.name}>
            <Link
              href={paths.bot(bot.name)}
              className="hover:bg-foreground/[0.03] hover:text-foreground/90 focus-visible:ring-ring/50 flex w-full items-baseline gap-2.5 rounded-md px-2 py-1 transition-colors outline-none focus-visible:ring-1"
            >
              <span className="w-28 shrink-0 truncate">{bot.name}</span>
              <span className="min-w-0 flex-1 truncate opacity-70">{bot.description}</span>
            </Link>
          </li>
        ))}
      </ul>
    </details>
  );
}

export type ChatViewProps = {
  id: string | undefined;
  serverLimit: ServerState["limit"];
  bots: BotSummary[] | undefined;
  onActivity: () => void;
};

export function ChatView({ id, serverLimit, bots, onActivity }: ChatViewProps) {
  const snapshot = useConversation(id);
  const { hash } = useLocation();
  const { timeline } = snapshot;
  const status = conversationStatus(timeline);
  const run = lastRun(timeline);
  const runningJobs = runningJobsOf(timeline);
  const [problem, setProblem] = useState<string>();
  const { sessions, reload } = useSessions(id, `${status} ${runningJobs} ${problem ?? ""}`);
  const link = sessions?.entrance;
  const blocked = link?.state === "missing" || link?.state === "unreadable";
  const [unrecorded, setUnrecorded] = useState<readonly QueuedMessage[]>([]);
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
  const createdId = useRef(id);
  const mounted = useRef(false);
  const failure = useRef<string>(undefined);
  const latest = useRef({ timeline, onActivity });
  latest.current = { timeline, onActivity };
  const composer = useRef<{ read: () => string; write: (text: string) => void }>({ read: () => "", write: () => undefined });

  const giveBack = useCallback((text: string, error?: string) => {
    if (mounted.current) {
      composer.current.write(joinDraft(text, composer.current.read()));
      setProblem(error);
      return;
    }
    if (createdId.current === undefined) return;
    const earlier = handoffs.get(createdId.current);
    handoffs.set(createdId.current, { draft: joinDraft(text, earlier?.draft ?? ""), error });
  }, []);

  const [outbox] = useState(
    () =>
      new Outbox({
        createId: () => crypto.randomUUID(),
        send: async ({ messageId, text }) => {
          createdId.current ??= (await api.createConversation()).id;
          await api.send(createdId.current, messageId, text);
        },
        isRetryable: isUnreachable,
        isRecorded: (messageId) => messageState(latest.current.timeline, messageId) !== undefined,
        wait,
        onChange: setUnrecorded,
        onDrained: () => {
          latest.current.onActivity();
          const created = createdId.current;
          if (id !== undefined || created === undefined || !mounted.current) return;
          handoffs.set(created, { draft: composer.current.read(), error: failure.current });
          navigate(paths.conversation(created));
        },
        onFailed: (text, reason) => {
          failure.current = `送信できませんでした（${reasonText(reason)}）`;
          giveBack(text, failure.current);
        },
      }),
  );

  const send = useCallback(
    (message: NewMessage) => {
      const text = textOf(message);
      if (text === "") return;
      setProblem(undefined);
      failure.current = undefined;
      outbox.enqueue(text);
    },
    [outbox],
  );

  const takeBack = useCallback(
    async (messageId: string, restore: boolean) => {
      const text = [...latest.current.timeline.queued, ...unrecorded].find((message) => message.messageId === messageId)?.text;
      if (text === undefined) return;
      setProblem(undefined);
      setLeaving((ids) => new Set(ids).add(messageId));
      const keep = (error: string) => {
        setProblem(error);
        setLeaving((ids) => new Set([...ids].filter((other) => other !== messageId)));
      };
      try {
        const target = () => createdId.current;
        const canceled =
          (await outbox.withdraw(messageId)) ||
          (target() !== undefined && (await retrying(() => api.cancelMessage(target()!, messageId), isUnreachable, wait))) ||
          messageState(latest.current.timeline, messageId) === "canceled";
        if (!canceled) keep("この文は、もうCoSに渡っています");
        else if (restore) giveBack(text);
      } catch (reason) {
        keep(`取り消せませんでした（${reasonText(reason)}）`);
      }
    },
    [outbox, unrecorded, giveBack],
  );

  const stop = useCallback(async (request: (conversationId: string) => Promise<boolean>, alreadyOver: string): Promise<boolean> => {
    if (createdId.current === undefined) return false;
    try {
      const stopped = await request(createdId.current);
      setProblem(stopped ? undefined : alreadyOver);
      return stopped;
    } catch (reason) {
      setProblem(`停止できませんでした（${reasonText(reason)}）`);
      return false;
    } finally {
      latest.current.onActivity();
    }
  }, []);
  const stopReply = useCallback(async () => {
    await stop((target) => api.stop(target, "reply"), "この返事はすでに終わっています");
  }, [stop]);
  const stopAll = useCallback(() => stop((target) => api.stop(target, "all"), "すでに全部終わっています"), [stop]);
  const stopJob = useCallback((jobId: string) => stop((target) => api.stopJob(target, jobId), "このbotはすでに終わっています"), [stop]);

  const { queued } = timeline;
  const holding = status === "running" || queued.length > 0;
  const queueItems = useMemo(() => {
    const sending = holding ? unrecorded.filter((message) => messageState(timeline, message.messageId) === undefined) : [];
    return [...queued, ...sending].map(({ messageId, text }) => ({ id: messageId, prompt: text, parts: [{ type: "text" as const, text }] }));
  }, [timeline, queued, holding, unrecorded]);
  const queue = useMemo<QueueAdapter>(
    () => ({
      items: queueItems,
      steerItems: [],
      enqueue: send,
      steer: send,
      move: () => undefined,
      edit: () => undefined,
      remove: (messageId) => void takeBack(messageId, false),
    }),
    [queueItems, send, takeBack],
  );
  const queueActions = useMemo(() => ({ leaving, edit: (messageId: string) => void takeBack(messageId, true) }), [leaving, takeBack]);

  const runtime = useExternalStoreRuntime<Item>({
    messages: timeline.items,
    convertMessage: convertItem,
    isRunning: status === "running",
    isDisabled: !snapshot.loaded,
    isSendDisabled: blocked,
    queue,
    onNew: async (message) => send(message),
    onCancel: stopReply,
  });
  composer.current = {
    read: () => runtime.thread.composer.getState().text,
    write: (text) => {
      runtime.thread.composer.setText(text);
      document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.focus();
    },
  };

  useEffect(() => {
    mounted.current = true;
    const place = id ?? NEW_CONVERSATION;
    const handoff = handoffs.get(place);
    if (handoff) {
      handoffs.delete(place);
      if (handoff.draft !== "") composer.current.write(handoff.draft);
      setProblem(handoff.error);
    }
    return () => {
      mounted.current = false;
    };
  }, [id]);

  const startNew = () => {
    handoffs.set(NEW_CONVERSATION, { draft: composer.current.read() });
    navigate(paths.home);
  };

  useEffect(() => {
    if (status !== "idle") onActivity();
  }, [status, runningJobs, onActivity]);

  const jobAnchor = hash.startsWith("#job-") ? hash.slice(1) : undefined;
  useEffect(() => {
    if (!snapshot.loaded || !jobAnchor) return;
    const timer = setTimeout(() => {
      const target = document.getElementById(jobAnchor);
      if (!target) return;
      target.scrollIntoView({ block: "start", behavior: "instant" });
      target.setAttribute("data-focused", "true");
    }, 120);
    return () => clearTimeout(timer);
  }, [snapshot.loaded, jobAnchor]);

  if (snapshot.missing) {
    return (
      <div className="mx-auto flex w-full max-w-[44rem] flex-col gap-2 px-6 py-10" data-page="conversation-missing" data-missing-conversation={id}>
        <h1 className="text-2xl font-medium tracking-tight">会話が見つかりません</h1>
        <p className="text-muted-foreground text-sm">左の一覧から選ぶか、新しい会話を始めてください。</p>
      </div>
    );
  }

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <QueueActionsContext value={queueActions}>
        <StopJobContext value={stopJob}>
          <JobSessionsContext value={sessions?.jobs ?? NO_JOBS}>
          <Thread
            data-conversation-id={id ?? ""}
            data-run-status={status}
            data-running-jobs={runningJobs}
            data-loaded={String(snapshot.loaded)}
            data-connection={snapshot.connection}
            data-session-state={link?.state}
            components={COMPONENTS}
            loading={!snapshot.loaded}
            scrollToBottomOnInitialize={!jobAnchor}
            welcome={<ThreadWelcome>何を進めますか？</ThreadWelcome>}
            welcomeFooter={<WelcomeBots bots={bots} />}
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
                {snapshot.connection === "lost" && (
                  <Notice tone="error" role="alert" data-part="connection-lost" title="サーバーにつながりません。接続が戻ると続きを読み込みます。" />
                )}
                <LimitBanner serverLimit={serverLimit} run={run} />
                <SessionNotice link={link} onStartNew={startNew} onReload={reload} />
                {problem && !blocked && <Notice tone="error" role="alert" data-part="send-error" title={problem} />}
              </div>
            }
          />
          </JobSessionsContext>
        </StopJobContext>
      </QueueActionsContext>
    </AssistantRuntimeProvider>
  );
}
