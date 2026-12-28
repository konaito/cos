import { AssistantRuntimeProvider, useAuiState, useExternalStoreRuntime, type ExternalStoreAdapter } from "@assistant-ui/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Thread, ThreadWelcome, type ThreadComponents } from "@/components/assistant-ui/elements/thread.aui";
import type { BotSummary, ServerState } from "../../shared/protocol.ts";
import { Notice } from "../components/Notice.tsx";
import { api } from "../lib/api.ts";
import { Link, navigate, paths, useLocation } from "../lib/router.tsx";
import { useConversation } from "../model/store.ts";
import { convertItem, type DelegateArtifact, type RunMeta as RunMetaData, type ToolArtifact } from "../model/thread.ts";
import { conversationStatus, jobsOf, lastRun, type Item, type RunItem } from "../model/timeline.ts";
import { JobCard, ToolStepView } from "./JobCard.tsx";
import { LimitBanner } from "./LimitBanner.tsx";
import { RunActivity, RunMeta, RunNotice } from "./RunFooter.tsx";

type OnNew = ExternalStoreAdapter<Item>["onNew"];

function useRun(): RunItem | undefined {
  return useAuiState((s) => (s.message.metadata.custom as Partial<RunMetaData>).run);
}

function ToolPart({ artifact }: { artifact?: unknown }) {
  const data = artifact as DelegateArtifact | ToolArtifact | undefined;
  if (data?.kind === "job") return <JobCard job={data.job} />;
  if (data?.kind === "tool") return <ToolStepView step={data.step} running={data.step.output === undefined} />;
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
    <section data-part="welcome-bots" className="flex flex-col">
      <h2 className="text-muted-foreground px-2 pb-1 text-xs font-medium">CoSが内容に合うbotを選んで任せます</h2>
      <ul>
        {callable.map((bot) => (
          <li key={bot.name} data-welcome-bot={bot.name}>
            <Link
              href={paths.bot(bot.name)}
              className="group hover:bg-foreground/[0.03] focus-visible:ring-ring/50 flex w-full items-baseline gap-2.5 rounded-md px-2 py-2 text-sm transition-colors outline-none focus-visible:ring-1"
            >
              <span className="w-32 shrink-0 truncate font-medium">{bot.name}</span>
              <span className="text-muted-foreground line-clamp-2 min-w-0 flex-1">{bot.description}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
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
  const status = conversationStatus(snapshot.timeline);
  const run = lastRun(snapshot.timeline);
  const runningJobs = run ? jobsOf(run).filter((job) => job.status === "running").length : 0;
  const [sendError, setSendError] = useState<string>();
  const createdId = useRef<string>(undefined);
  const restoreText = useRef<(text: string) => void>(() => undefined);

  const onNew = useCallback<OnNew>(
    async (message) => {
      const text = message.content
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("")
        .trim();
      if (text === "") return;
      setSendError(undefined);
      try {
        const target = id ?? (createdId.current ??= (await api.createConversation()).id);
        const result = await api.send(target, text);
        if (!result.accepted) throw new Error(result.reason);
        if (id === undefined) navigate(paths.conversation(target));
      } catch (reason) {
        setSendError(`送信できませんでした（${reason instanceof Error ? reason.message : String(reason)}）`);
        restoreText.current(text);
      }
      onActivity();
    },
    [id, onActivity],
  );

  const onCancel = useCallback(async () => {
    if (id === undefined) return;
    await api.stop(id).then(
      (stopped) => {
        if (!stopped) setSendError("この依頼はすでに終わっています");
      },
      (reason: unknown) => setSendError(`停止できませんでした（${String(reason)}）`),
    );
    onActivity();
  }, [id, onActivity]);

  const runtime = useExternalStoreRuntime<Item>({
    messages: snapshot.timeline.items,
    convertMessage: convertItem,
    isRunning: status === "running",
    isDisabled: !snapshot.loaded,
    onNew,
    onCancel,
  });
  restoreText.current = (text) => runtime.thread.composer.setText(text);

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
      <Thread
        data-conversation-id={id ?? ""}
        data-run-status={status}
        data-loaded={String(snapshot.loaded)}
        data-connection={snapshot.connection}
        components={COMPONENTS}
        loading={!snapshot.loaded}
        scrollToBottomOnInitialize={!jobAnchor}
        welcome={<ThreadWelcome>何を進めますか？</ThreadWelcome>}
        welcomeFooter={<WelcomeBots bots={bots} />}
        composerHeader={
          <div className="flex flex-col gap-2 empty:hidden">
            {snapshot.connection === "lost" && (
              <Notice tone="error" role="alert" data-part="connection-lost" title="サーバーにつながりません。接続が戻ると続きを読み込みます。" />
            )}
            <LimitBanner serverLimit={serverLimit} run={run} />
            {sendError && <Notice tone="error" role="alert" data-part="send-error" title={sendError} />}
          </div>
        }
      />
    </AssistantRuntimeProvider>
  );
}
