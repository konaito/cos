import { AssistantRuntimeProvider, useAuiState, useExternalStoreRuntime, type AttachmentAdapter, type ExternalStoreAdapter } from "@assistant-ui/react";
import { ChevronRightIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { Thread, ThreadWelcome, type ThreadComponents } from "@/components/assistant-ui/elements/thread.aui";
import { MAX_IMAGES, type BotSummary, type ServerState } from "../../shared/protocol.ts";
import { Notice } from "../components/Notice.tsx";
import { api, connectionProblem } from "../lib/api.ts";
import { ACCEPT, filePaths, pastedFiles, prepareImage, withPaths, type DraftImage } from "../lib/attach.ts";
import { Link, navigate, paths, useLocation } from "../lib/router.tsx";
import { joinDraft, Outbox, retrying } from "../model/outbox.ts";
import { useConversation } from "../model/store.ts";
import { convertItem, type DelegateArtifact, type RunMeta as RunMetaData, type ToolArtifact } from "../model/thread.ts";
import { conversationStatus, lastRun, messageState, runningJobsOf, type Item, type QueuedMessage, type RunItem } from "../model/timeline.ts";
import { JobCard, StopJobContext, ToolStepView } from "./JobCard.tsx";
import { LimitBanner } from "./LimitBanner.tsx";
import { QueueActionsContext, QueuedMessages } from "./QueuedMessages.tsx";
import { RunActivity, RunMeta, RunNotice } from "./RunFooter.tsx";
import { CopyResumeCommand, JobSessionsContext, SessionNotice, useSessions } from "./SessionLink.tsx";
import { StopButton } from "./StopButton.tsx";

type QueueAdapter = NonNullable<ExternalStoreAdapter<Item>["queue"]>;
type NewMessage = Parameters<QueueAdapter["enqueue"]>[0];
// 入力欄に書きかけの物。
type Draft = { text: string; images: DraftImage[] };
type Handoff = { draft: Draft; error?: string };
const EMPTY_DRAFT: Draft = { text: "", images: [] };
const restored = (images: string[]): DraftImage[] => images.map((src) => ({ name: "画像", src }));
const joinDrafts = (back: Draft, draft: Draft): Draft => ({ text: joinDraft(back.text, draft.text), images: [...back.images, ...draft.images] });

// 画像は貼り付けとドロップで読み込んでから添えるので、ファイルをそのまま受ける口は使わない。
const unused = () => Promise.reject(new Error("画像は貼り付けかドロップで添える"));
const ATTACHMENTS: AttachmentAdapter = { accept: ACCEPT, add: unused, send: unused, remove: () => Promise.resolve() };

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

function imagesOf(message: NewMessage): string[] {
  return (message.attachments ?? []).flatMap((attachment) => attachment.content.flatMap((part) => (part.type === "image" ? [part.image] : [])));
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
  const composer = useRef<{ read: () => Draft; write: (draft: Draft) => void; attach: (image: DraftImage) => void }>({ read: () => EMPTY_DRAFT, write: () => undefined, attach: () => undefined });
  // 読み込みの途中の画像の数。0 になるまで送らせない。
  const [preparing, setPreparing] = useState(0);
  const attaching = useRef<Promise<void>>(Promise.resolve());

  const giveBack = useCallback((back: Draft, error?: string) => {
    if (mounted.current) {
      composer.current.write(joinDrafts(back, composer.current.read()));
      setProblem(error);
      return;
    }
    if (createdId.current === undefined) return;
    const earlier = handoffs.get(createdId.current);
    handoffs.set(createdId.current, { draft: joinDrafts(back, earlier?.draft ?? EMPTY_DRAFT), error });
  }, []);

  const [outbox] = useState(
    () =>
      new Outbox({
        createId: () => crypto.randomUUID(),
        send: async ({ messageId, text, images }) => {
          createdId.current ??= (await api.createConversation()).id;
          await api.send(createdId.current, messageId, text, images);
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
      setProblem(undefined);
      failure.current = undefined;
      outbox.enqueue(text, images);
    },
    [outbox],
  );

  const takeBack = useCallback(
    async (messageId: string, restore: boolean) => {
      const found = [...latest.current.timeline.queued, ...unrecorded].find((message) => message.messageId === messageId);
      if (found === undefined) return;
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
        else if (restore) {
          const images = await Promise.all((found.images ?? []).map((src) => api.image(src))).catch(() => undefined);
          giveBack({ text: found.text, images: restored(images ?? []) }, images ? undefined : "画像は読み直せなかったので、文だけを戻しました");
        }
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
    return [...queued, ...sending].map(({ messageId, text, images }) => {
      const shown = images ? `${text}（画像${images.length}枚）` : text;
      return { id: messageId, prompt: shown, parts: [{ type: "text" as const, text: shown }] };
    });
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
    isSendDisabled: blocked || preparing > 0,
    adapters: { attachments: ATTACHMENTS },
    queue,
    onNew: async (message) => send(message),
    onCancel: stopReply,
  });
  const attach = ({ name, src }: DraftImage) =>
    void runtime.thread.composer.addAttachment({ id: crypto.randomUUID(), type: "image", name, contentType: src.slice("data:".length, src.indexOf(";")), content: [{ type: "image", image: src }] });
  composer.current = {
    read: () => {
      const { text, attachments } = runtime.thread.composer.getState();
      return { text, images: attachments.flatMap(({ name, content }) => (content ?? []).flatMap((part) => (part.type === "image" ? [{ name, src: part.image }] : []))) };
    },
    write: ({ text, images }) => {
      runtime.thread.composer.setText(text);
      if (runtime.thread.composer.getState().attachments.length > 0) void runtime.thread.composer.clearAttachments();
      images.forEach(attach);
      document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.focus();
    },
    attach,
  };

  // 画面を作った直後の入力欄は、添えた画像を落とす。会話を読み終えてから添える。
  const [arriving, setArriving] = useState<readonly DraftImage[]>([]);
  useEffect(() => {
    if (!snapshot.loaded || arriving.length === 0) return;
    arriving.forEach((image) => composer.current.attach(image));
    setArriving([]);
  }, [snapshot.loaded, arriving]);

  const addFiles = useCallback((files: File[]) => {
    if (files.length === 0) return;
    setProblem(undefined);
    setPreparing((count) => count + 1);
    // 枚数を数え間違えないよう、順に読み込む。
    attaching.current = attaching.current.then(async () => {
      const failures: string[] = [];
      for (const file of files) {
        if (composer.current.read().images.length >= MAX_IMAGES) {
          failures.push(`画像は1通に${MAX_IMAGES}枚までです。超えた分は添えていません`);
          break;
        }
        try {
          const image = await prepareImage(file);
          if (mounted.current) composer.current.attach(image);
          else giveBack({ text: "", images: [image] });
        } catch (reason) {
          failures.push(reasonText(reason));
        }
      }
      if (failures.length > 0) setProblem(failures.join("。"));
      setPreparing((count) => count - 1);
    });
  }, [giveBack]);

  const paste = (event: ClipboardEvent) => {
    if (!(event.target instanceof HTMLTextAreaElement)) return;
    const files = pastedFiles([...event.clipboardData.files], event.clipboardData.getData("text/plain"));
    if (!files) return;
    event.preventDefault();
    addFiles(files);
  };
  // ファイルを受けないと、ブラウザはそのファイルを開いて画面を離れる。
  const dragOver = (event: DragEvent) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };
  const drop = (event: DragEvent) => {
    const paths = filePaths(event.dataTransfer.getData("text/uri-list"));
    if (paths.length === 0 && !event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    const files = [...event.dataTransfer.files];
    const images = files.filter((file) => file.type.startsWith("image/"));
    const others = files.filter((file) => !file.type.startsWith("image/"));
    const pictured = new Set(images.map((file) => file.name));
    const wanted = paths.filter((path) => !pictured.has(path.split("/").filter(Boolean).at(-1) ?? ""));
    addFiles(images);
    if (wanted.length > 0) {
      const { text, images: kept } = composer.current.read();
      composer.current.write({ text: withPaths(text, wanted), images: kept });
    } else if (others.length > 0) {
      setProblem(`${others.map((file) => `「${file.name}」`).join("")}のパスは入れられません。ブラウザは、ドロップしたファイルの場所を画面に渡しません。Finder で選んで option+command+C を押すとパス名を写せるので、ここに貼ってください`);
    }
  };

  useEffect(() => {
    mounted.current = true;
    const place = id ?? NEW_CONVERSATION;
    const handoff = handoffs.get(place);
    if (handoff) {
      handoffs.delete(place);
      if (handoff.draft.text !== "") composer.current.write({ text: handoff.draft.text, images: [] });
      setArriving(handoff.draft.images);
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
            onPaste={paste}
            onDragOver={dragOver}
            onDrop={drop}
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
