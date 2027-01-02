import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { attachedOf, type Attached, type PersistedBody, type RunStatus, type SentFile, TERMINAL } from "../shared/protocol.ts";
import { filesOfNote } from "./uploads.ts";
import type { KeptRun } from "./kept.ts";
import { opens, type TimedEvent } from "./events.ts";
import { NOTICE_HEAD, noticedJobs } from "./notice.ts";
import { MessageReducer } from "./reducer.ts";
import type { Entry, Transcript } from "./transcript.ts";

// until は、ターミナルで続けた分をここまで控えに写したという印。skipped は、画面に出さなかった知らない形の数。
type Replay = { events: TimedEvent[]; until?: string; held: boolean; skipped: Record<string, number> };

// 記録に保存する値。台帳の判定にも使う。画面での呼び方は web/lib/format.ts の profileLabel。
export { TERMINAL };
// ターミナルで動いている途中の1通は、終わるまで写さない。強制終了で終わりが書かれないこともあるので、この時間で打ち切る。
export const QUIET_MS = 10 * 60_000;

type Block = { type: string; [key: string]: unknown };
type Step = { at: string; entry: Entry; parent?: string };
type Heard = ({ kind: "ask" | "notice"; text: string } & Attached) | { kind: "interrupted" } | { kind: "none" };

const QUIET_TYPES = new Set([
  "attachment", "system", "progress", "summary", "mode", "permission-mode", "queue-operation", "agent-setting", "agent-name", "agent-color",
  "last-prompt", "ai-title", "custom-title", "tag", "pr-link", "cost-state", "tools-used", "atis-latch", "file-history-snapshot",
  "file-history-delta", "api-request", "api-request-route", "api-request-blob", "api-request-shape", "session-owner", "fork-context-ref",
]);
const KNOWN_BLOCKS = new Set(["text", "thinking", "redacted_thinking", "tool_use", "tool_result", "image", "document"]);
const ENDS = new Set(["end_turn", "stop_sequence", "max_tokens", "refusal"]);
const INTERRUPTED = /^\[Request interrupted by user/;
const COMMAND = /<command-name>([\s\S]*?)<\/command-name>/;
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/;
const MACHINE_TEXT = /^<(?:local-command-|task-notification|bash-|system-reminder)/;

// サーバーが SDK から動かした分には sdk-ts が付く。ほかは、ターミナルなどサーバーの外で続けた分。
const isTerminal = (entry: Entry) => typeof entry.entrypoint === "string" && entry.entrypoint !== "sdk-ts";

const contentOf = (entry: Entry): unknown => (entry.message as { content?: unknown } | undefined)?.content;
const blocksOf = (entry: Entry): Block[] => {
  const content = contentOf(entry);
  return Array.isArray(content) ? (content as Block[]) : [];
};

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Block[])
    .flatMap((block) => (block.type === "text" ? [String(block.text ?? "")] : block.type === "image" || block.type === "document" ? [`[${block.type}]`] : []))
    .join("\n");
}

function saidIn(text: string): Heard {
  const trimmed = text.trim();
  if (INTERRUPTED.test(trimmed)) return { kind: "interrupted" };
  const command = COMMAND.exec(trimmed)?.[1];
  if (command !== undefined) return { kind: "ask", text: `${command} ${COMMAND_ARGS.exec(trimmed)?.[1] ?? ""}`.trim() };
  if (trimmed === "" || MACHINE_TEXT.test(trimmed)) return { kind: "none" };
  return { kind: "ask", text: trimmed };
}

// 記録の中の画像を置いて、画面の控えに書く名前を返す。置けない形なら undefined。
export type KeepImage = (mediaType: string, data: string) => string | undefined;

// 置けた画像と、添えたファイルの案内は文から外す。置けない画像は [image] のまま残し、黙って消さない。
function spoken(content: unknown, keep: KeepImage | undefined): Heard {
  const images: string[] = [];
  const files: SentFile[] = [];
  const unnoted = !Array.isArray(content) ? content : (content as Block[]).filter((block) => {
    const found = block.type === "text" ? filesOfNote(String(block.text)) : undefined;
    files.push(...(found ?? []));
    return found === undefined;
  });
  const rest = !keep || !Array.isArray(unnoted) ? unnoted : (unnoted as Block[]).filter((block) => {
    const source = block.type === "image" ? (block.source as { type?: string; media_type?: string; data?: string } | undefined) : undefined;
    const name = source?.type === "base64" ? keep(String(source.media_type), String(source.data)) : undefined;
    if (name !== undefined) images.push(name);
    return name === undefined;
  });
  const text = textOf(rest);
  const words = saidIn(text);
  const attached = attachedOf({ images, files });
  if (images.length === 0 && files.length === 0) return words;
  if (words.kind === "ask") return { ...words, ...attached };
  return text.trim() === "" ? { kind: "ask", text: "", ...attached } : words;
}

// 返事の途中で足された文は、user の行ではなく attachment に残る。
function said(entry: Entry, keep?: KeepImage): Heard {
  if (entry.isMeta === true || entry.isCompactSummary === true) return { kind: "none" };
  if (entry.type === "user") return blocksOf(entry).some((block) => block.type === "tool_result") ? { kind: "none" } : spoken(contentOf(entry), keep);
  const attachment = entry.attachment as { type?: string; prompt?: unknown; commandMode?: string; isMeta?: boolean } | undefined;
  if (attachment?.type !== "queued_command" || attachment.commandMode !== "prompt" || attachment.isMeta === true) return { kind: "none" };
  return spoken(attachment.prompt, keep);
}

function heard(entry: Entry, jobs: ReadonlySet<string>, keep?: KeepImage): Heard {
  const words = said(entry, keep);
  if (words.kind !== "ask" || isTerminal(entry) || !words.text.startsWith(NOTICE_HEAD)) return words;
  // bot の一覧が変わったという知らせは、画面には出ない。
  return noticedJobs(words.text, jobs).length > 0 ? { ...words, kind: "notice" } : { kind: "none" };
}

// 途中で止まった1通を resume すると、Claude Code が返事の形の埋め草を足す。
const isFiller = (entry: Entry) =>
  entry.type === "assistant" && (entry.message as { model?: string } | undefined)?.model === "<synthetic>" && !entry.error && entry.isApiErrorMessage !== true;

function idsOf(entry: Entry): string[] {
  const source = (entry.attachment as { source_uuid?: unknown } | undefined)?.source_uuid;
  return [entry.uuid, source].filter((id): id is string => typeof id === "string");
}

function stepsOf(entries: Entry[], parent: string | undefined, skipped: Record<string, number>): Step[] {
  const seen = new Set<string>();
  const steps: Step[] = [];
  const skip = (what: string) => {
    skipped[what] = (skipped[what] ?? 0) + 1;
  };
  for (const entry of entries) {
    const spoken = entry.type === "user" || entry.type === "assistant";
    if (!spoken && !QUIET_TYPES.has(entry.type)) skip(entry.type);
    if (!spoken && said(entry).kind === "none") continue;
    if ((parent === undefined && entry.isSidechain === true) || isFiller(entry)) continue;
    if (typeof entry.timestamp !== "string") {
      skip("時刻の無い行");
      continue;
    }
    const ids = idsOf(entry);
    if (ids.some((id) => seen.has(id))) continue;
    for (const id of ids) seen.add(id);
    for (const block of blocksOf(entry)) if (!KNOWN_BLOCKS.has(block.type)) skip(`${entry.type}の${block.type}`);
    steps.push({ at: entry.timestamp, entry, parent });
  }
  return steps;
}

// それぞれの並びは変えずに、時刻の早い物から取る。同じ時刻なら先の並びを取る。
export function mergeByTime<T extends { at: string }>(lists: T[][]): T[] {
  const heads = lists.map(() => 0);
  const merged: T[] = [];
  for (;;) {
    let first = -1;
    for (const [i, list] of lists.entries()) {
      const item = list[heads[i]!];
      if (item && (first < 0 || item.at < lists[first]![heads[first]!]!.at)) first = i;
    }
    if (first < 0) return merged;
    merged.push(lists[first]![heads[first]!++]!);
  }
}

function asMessage({ entry, parent }: Step): SDKMessage {
  return { type: entry.type, message: entry.message, parent_tool_use_id: parent ?? null, ...(entry.error ? { error: entry.error } : {}) } as unknown as SDKMessage;
}

type Run = {
  reducer: MessageReducer;
  kept?: KeptRun;
  sessionId: string;
  startedAt: string;
  lastAt: string;
  model?: string;
  terminal: boolean;
  ended: boolean;
  interrupted: boolean;
  announcedAt: number;
  events: TimedEvent[];
};

function finishedBody({ status, interrupted, paused, detail, limit, turns, usage, durationMs, held, carried, notice, retry }: KeptRun): PersistedBody {
  return { kind: "run_finished", status, interrupted, paused, detail, limit, turns, usage, durationMs, held, carried, notice, retry };
}

function endOf(run: Run): { at: string; status: RunStatus; body: PersistedBody } {
  if (run.kept) return { at: run.kept.endedAt, status: run.kept.status, body: finishedBody(run.kept) };
  const failed = run.reducer.outcome;
  const status = run.interrupted ? "aborted" : (failed?.status ?? (run.ended ? "done" : "aborted"));
  const durationMs = Math.max(0, Date.parse(run.lastAt) - Date.parse(run.startedAt));
  return { at: run.lastAt, status, body: { kind: "run_finished", status, detail: failed?.detail, limit: failed?.limit, durationMs } };
}

function closed(run: Run): TimedEvent[] {
  const end = endOf(run);
  const { kept } = run;
  const started: TimedEvent = {
    at: run.events[run.announcedAt - 1]?.at ?? run.startedAt,
    body: { kind: "run_started", profile: kept?.profile ?? (run.terminal ? TERMINAL : ""), model: kept?.model ?? run.model, sessionId: run.sessionId, agents: kept?.agents ?? [] },
  };
  const left = run.reducer.closeOpenJobs(end.status, "") as PersistedBody[];
  return [...run.events.slice(0, run.announcedAt), started, ...run.events.slice(run.announcedAt), ...left.map((body) => ({ at: end.at, body })), { at: end.at, body: end.body }];
}

export type ReplayOptions = {
  runs?: KeptRun[];
  // 会話の bot の ID。知らせの行を、どの bot の終わりかに直す。
  jobs?: ReadonlySet<string>;
  // ターミナルで続けた分だけを返す。after より後の行に限る。
  terminalOnly?: boolean;
  after?: string;
  now?: number;
  keep?: KeepImage;
};

class Replayer {
  readonly events: TimedEvent[] = [];
  readonly used = new Set<KeptRun>();
  #run?: Run;
  #clock = 0;

  constructor(
    private readonly sessionId: string,
    private readonly runs: KeptRun[],
    private readonly jobs: ReadonlySet<string>,
    private readonly keep: KeepImage | undefined,
    public until: string | undefined,
  ) {}

  add(step: Step): void {
    this.#clock = Date.parse(step.at);
    const words = step.parent === undefined ? heard(step.entry, this.jobs, this.keep) : { kind: "none" as const };
    if (words.kind === "ask" || words.kind === "notice") this.#told(step, words);
    else if (words.kind === "none") this.#worked(step);
    else if (this.#run) Object.assign(this.#run, { interrupted: true, lastAt: step.at });
  }

  unfinished(now: number): boolean {
    const run = this.#run;
    return run !== undefined && run.kept === undefined && !run.ended && !run.interrupted && run.reducer.outcome === undefined && now - Date.parse(run.lastAt) < QUIET_MS;
  }

  finish(): void {
    const run = this.#run;
    if (!run) return;
    this.events.push(...closed(run));
    if (run.terminal && (this.until === undefined || run.lastAt > this.until)) this.until = run.lastAt;
    this.#run = undefined;
  }

  #begin({ at, entry }: Step): Run {
    this.finish();
    const kept = this.runs.find((candidate) => candidate.ask === undefined && candidate.startedAt <= at && at <= candidate.endedAt);
    if (kept) this.used.add(kept);
    return (this.#run = { reducer: new MessageReducer(() => this.#clock), kept, sessionId: this.sessionId, startedAt: at, lastAt: at, terminal: isTerminal(entry), ended: false, interrupted: false, announcedAt: 0, events: [] });
  }

  // 持ち主の文か、終わった bot の知らせ。返事の途中でなければ、ここから次の返事が始まる。
  #told(step: Step, words: Extract<Heard, { text: string }>): void {
    const { at, entry } = step;
    const current = this.#run;
    const during = current !== undefined && (current.kept ? at <= current.kept.endedAt : entry.type === "attachment" && !current.ended);
    const run = during ? current : this.#begin(step);
    const asked = words.kind === "ask" ? { kind: "user" as const, text: words.text, ...attachedOf(words) } : undefined;
    // 終わった bot の知らせは持ち主の文の前に渡るが、画面では持ち主の文から始まる。
    if (during && asked && run.kept && run.events.every(({ body }) => body.kind === "notices" && !body.during)) {
      run.events = [{ at: run.startedAt, body: asked }, ...run.events.map(({ at, body }): TimedEvent => ({ at, body: { ...body, during } as PersistedBody }))];
      return;
    }
    run.events.push({ at, body: { ...(asked ?? { kind: "notices", jobIds: noticedJobs(words.text, this.jobs) }), ...(during ? { during } : {}) } });
    if (!during) run.announcedAt = 1;
    run.lastAt = at;
  }

  #worked(step: Step): void {
    const { at, entry, parent } = step;
    if (entry.type !== "assistant" && !blocksOf(entry).some((block) => block.type === "tool_result")) return;
    const run = this.#run ?? this.#begin(step);
    run.lastAt = at;
    if (parent === undefined && entry.type === "assistant") {
      const message = entry.message as { model?: string; stop_reason?: string | null };
      if (message.model && message.model !== "<synthetic>") run.model ??= message.model;
      run.ended = ENDS.has(message.stop_reason ?? "") && blocksOf(entry).some((block) => block.type === "text");
    } else if (parent === undefined) run.ended = false;
    for (const body of run.reducer.handle(asMessage(step)).events) run.events.push({ at, body: body as PersistedBody });
  }
}

// 記録に行が無い返事。待たせた印と残った文は落とさない。
function withoutLines(kept: KeptRun): TimedEvent[] {
  if (kept.notice) return [{ at: kept.endedAt, body: finishedBody(kept) }];
  const opening: PersistedBody = kept.ask === undefined ? { kind: "notices", jobIds: [] } : { kind: "user", text: kept.ask, ...attachedOf({ images: kept.askImages, files: kept.askFiles }) };
  return [{ at: kept.startedAt, body: opening }, { at: kept.endedAt, body: finishedBody(kept) }];
}

// 知らせの時刻がターミナルの返事の途中でも、返事は割らずに後へ回す。時刻は対応済みの境目なので変えない。
function noticesAfterRuns(events: TimedEvent[]): TimedEvent[] {
  const placed: TimedEvent[] = [];
  let waiting: TimedEvent[] = [];
  let open = false;
  for (const event of events) {
    if (event.body.kind === "run_finished" && event.body.notice) {
      (open ? waiting : placed).push(event);
      continue;
    }
    placed.push(event);
    open = opens(event.body, open);
    if (!open) {
      placed.push(...waiting);
      waiting = [];
    }
  }
  return [...placed, ...waiting];
}

// CoS のセッションの記録を、画面の控えと同じ形のイベントに直す。
export function replaySession(transcript: Transcript, { runs = [], jobs = new Set(), terminalOnly = false, after, now = Date.now(), keep }: ReplayOptions = {}): Replay {
  const skipped: Record<string, number> = {};
  const steps = mergeByTime([stepsOf(transcript.entries, undefined, skipped), ...transcript.subagents.map((agent) => stepsOf(agent.entries, agent.toolUseId, skipped))]).filter(
    ({ at, entry }) => !terminalOnly || (isTerminal(entry) && (after === undefined || at > after)),
  );
  const replayer = new Replayer(transcript.sessionId, runs, jobs, keep, after);
  for (const step of steps) replayer.add(step);
  const held = replayer.unfinished(now);
  if (!held) replayer.finish();
  const unstarted = terminalOnly ? [] : runs.filter((kept) => kept.ask !== undefined || (!replayer.used.has(kept) && (kept.held || kept.carried || kept.notice)));
  return { events: noticesAfterRuns(mergeByTime([replayer.events, unstarted.flatMap(withoutLines)])), until: replayer.until, held, skipped };
}

type ReplayedBot = { id: string; bot: string; title: string; parentId?: string; startedAt: string; status: RunStatus | "running" };

// 同じ記録を、bot の仕事の中の出来事として読む。
function insideJob(jobId: string, events: TimedEvent[]): TimedEvent[] {
  return events.flatMap(({ at, body }): TimedEvent[] => {
    if (body.kind === "user") return [{ at, body: { kind: "job_message", jobId, text: body.text } }];
    if (body.kind === "text" || body.kind === "tool_call" || body.kind === "tool_result") return [{ at, body: { ...body, jobId } }];
    return [];
  });
}

export function replayBotTerminal(jobId: string, transcript: Transcript, after?: string): Replay {
  const replay = replaySession(transcript, { terminalOnly: true, after });
  return { ...replay, events: insideJob(jobId, replay.events) };
}

// bot 1体の記録から、委譲のカードを作り直す。記録が無い bot も、頼んだことは残す。
export function replayBot(record: ReplayedBot, transcript: Transcript | undefined): Replay {
  const { id: jobId, bot: botId, title: description, parentId, startedAt } = record;
  const replay = transcript ? replaySession(transcript) : { events: [], held: false, skipped: {} };
  const inside = insideJob(jobId, replay.events);
  const first = inside.findIndex(({ body }) => body.kind === "job_message");
  const prompt = first < 0 ? undefined : (inside.splice(first, 1)[0]!.body as { text: string }).text;
  const lastText = inside.findLast(({ body }) => body.kind === "text")?.body as { text: string } | undefined;
  const endedAt = inside.at(-1)?.at ?? startedAt;
  return {
    ...replay,
    events: [
      { at: startedAt, body: { kind: "job_started", jobId, botId, description, prompt: prompt ?? "", detached: true, ...(parentId ? { parentJobId: parentId } : {}) } },
      ...inside,
      {
        at: endedAt,
        body: {
          kind: "job_finished",
          jobId,
          botId,
          status: record.status === "running" ? "aborted" : record.status,
          reply: transcript ? (lastText?.text ?? "") : "Claude Codeの記録が無いので、内容を表示できません",
          durationMs: Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)),
          // 続きを待っていた時間も含むので、所要時間の集計には使わない。
          rebuilt: true,
        },
      },
    ],
  };
}
