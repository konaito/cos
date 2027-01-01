// cam のほかのプロバイダーの1番を進める。止め方、更新の後回し、ターン数、読まれなかった文は、claude.ts の runTurn と同じ扱いにする。
import { LEAD_TOOLS, type EventBody, type ProviderTrouble, type RunStatus, type RunUsage } from "../../shared/protocol.ts";
import { bodyOf, readMemory } from "../agents.ts";
import type { TurnRequest, TurnResult } from "../claude.ts";
import type { Config } from "../config.ts";
import { deskToolsOf } from "../desk.ts";
import { PAUSED } from "../gate.ts";
import type { Letter } from "../mail.ts";
import { redact } from "../redact.ts";
import { providerGate } from "./gate.ts";
import { TroubleError, type Context, type Conversation, type PromptEnd, type Runtime, type ToolCall } from "./types.ts";

const STOP_GRACE_MS = 10_000;
const OUTPUT_LIMIT = 20_000;

function instructionsOf(request: TurnRequest): string {
  const agent = request.policy.agents.find(({ name }) => name === request.bot);
  const { memoryDir } = request.policy.of(request.bot);
  const index = readMemory(memoryDir).find(({ file }) => file === "MEMORY.md");
  const memory = index ? `# 記憶（${memoryDir}/MEMORY.md）\n\n${index.content}` : undefined;
  return [agent && bodyOf(agent), request.rules, memory].filter(Boolean).join("\n\n");
}

const added = (sum: RunUsage | undefined, next: RunUsage | undefined): RunUsage | undefined =>
  sum && next ? (Object.fromEntries(Object.entries(sum).map(([key, value]) => [key, value + next[key as keyof RunUsage]])) as RunUsage) : (next ?? sum);

export async function drive(config: Config, label: string, runtime: Runtime, request: TurnRequest, resume?: string, { graceMs = STOP_GRACE_MS } = {}): Promise<TurnResult> {
  const started = Date.now();
  const { signal, pause } = request;
  const empty = { text: "", durationMs: 0, rounds: 0, made: [], unread: request.letters };
  if (signal.aborted) return { status: "aborted", detail: "止められました", ...empty };
  if (pause?.asked.aborted) return { status: "aborted", detail: PAUSED.message, ...empty, paused: true };

  const maxTurns = request.maxTurns ?? config.maxTurns;
  let conversation: Conversation | undefined;
  let rounds = 0;
  let prompts = 0;
  let said = "";
  let draft = "";
  let usage: RunUsage | undefined;
  let pausing = false;
  let outOfTurns = false;
  // 後回しのために、道具を止めた。番が普通に終わっても、仕事は残っている。
  let held = false;
  let over = false;
  // まだ読まれたと分からない文と、そのうち次の prompt で渡す文。
  const pending = new Map<string, Letter>();
  let queue: Letter[] = [];
  let handing: Letter[] = [];
  const take = (letters: Letter[]) => {
    for (const each of letters) pending.set(each.id, each);
    return letters;
  };
  const read = (letters: Letter[]) => {
    const fresh = letters.filter(({ id }) => pending.delete(id));
    if (fresh.length > 0) request.onRead?.(fresh);
  };
  queue = take([...request.letters]);

  const gaveUp = Promise.withResolvers<undefined>();
  let grace: ReturnType<typeof setTimeout> | undefined;
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    grace = setTimeout(() => gaveUp.resolve(undefined), graceMs);
    void Promise.resolve(conversation?.interrupt()).catch((error: unknown) => console.warn(`${label} を中断できなかった: ${String(error)}`));
  };
  const onCut = () => {
    pausing = true;
    stop();
  };
  signal.addEventListener("abort", stop, { once: true });
  pause?.cut.addEventListener("abort", onCut, { once: true });

  const quiet = new Map<string, EventBody>();
  const emit = (event: EventBody) => {
    if (over) return;
    read(handing);
    if (event.kind === "text_delta") draft += event.delta;
    if (event.kind === "text") {
      said = event.text;
      draft = "";
    }
    // bot を立てる道具は、うまくいけば委譲のカードで見える。止められたときだけ、呼び出しとして見せる。
    if (event.kind === "tool_call" && LEAD_TOOLS.includes(event.name)) {
      quiet.set(event.id, event);
      return;
    }
    if (event.kind === "tool_result") {
      const call = quiet.get(event.id);
      quiet.delete(event.id);
      if (call && !event.isError) return;
      if (call) request.onEvent(call);
      request.onEvent({ ...event, output: event.output.slice(0, OUTPUT_LIMIT) });
      return;
    }
    request.onEvent(event);
  };

  let end: PromptEnd | undefined;
  let failure: string | undefined;
  let trouble: ProviderTrouble | undefined;
  try {
    const desk = request.desk ? deskToolsOf(request.desk) : [];
    const gate = providerGate(config, request, { tools: runtime.tools, desk, canRewrite: runtime.canRewrite });

    const steer = async () => {
      const more = conversation?.steer ? (request.more?.() ?? []) : [];
      if (more.length === 0) return;
      take(more);
      if (await conversation!.steer!(more)) read(more);
      else queue.push(...more);
    };
    const judge: Context["judge"] = async (call: ToolCall) => {
      read(handing);
      if (signal.aborted || over) return { allow: false, reason: "止められました" };
      if (pause?.asked.aborted) {
        held = true;
        onCut();
        return { allow: false, reason: `${PAUSED.message}。この操作はまだ実行していません。続きを始める知らせが届いたら、もう一度実行してかまいません` };
      }
      if (rounds >= maxTurns) {
        outOfTurns = true;
        stop();
        return { allow: false, reason: `ターン数の上限（${maxTurns}）に達しました` };
      }
      rounds++;
      const ruling = await gate.judge(call, signal);
      await steer();
      return ruling;
    };
    const callDesk: Context["callDesk"] = async (name, input) => {
      const tool = desk.find((candidate) => candidate.name === name);
      const ruling = await judge({ name, input });
      if (!tool || !ruling.allow) return { text: ruling.allow ? `${name} はありません` : ruling.reason, isError: true };
      return tool.call(input);
    };

    const opening = runtime.open(config, { request, resume, instructions: instructionsOf(request), desk, callDesk, judge, shellEnv: gate.shellEnv, emit });
    // 見切った後に開いた分も閉じる。
    void opening.then((opened) => (over ? opened.close() : undefined)).catch(() => {});
    conversation = await Promise.race([opening, gaveUp.promise]);
    if (conversation) {
      request.onSession?.({ sessionId: conversation.sessionId, model: conversation.model, agents: [], provider: request.chosen?.provider });
      while (!stopping && queue.length > 0) {
        handing = queue;
        queue = [];
        prompts++;
        end = await Promise.race([conversation.prompt(handing), gaveUp.promise]);
        if (!end) break;
        usage = added(usage, end.usage);
        if (end.status !== "done") break;
        read(handing);
        queue.push(...take(request.more?.() ?? []));
        if (pause?.asked.aborted && queue.length > 0) pausing = true;
        if (pausing) break;
      }
    }
  } catch (error) {
    if (error instanceof TroubleError) trouble = error.trouble;
    else failure = String(error);
  } finally {
    over = true;
    clearTimeout(grace);
    signal.removeEventListener("abort", stop);
    pause?.cut.removeEventListener("abort", onCut);
    await Promise.resolve(conversation?.close()).catch((error: unknown) => console.warn(`${label} を閉じられなかった: ${String(error)}`));
  }
  trouble ??= end?.trouble;

  const finished = end?.status === "done" && queue.length === 0 && !held && !outOfTurns;
  const paused = pausing && !finished && !signal.aborted && trouble?.kind !== "usage_limit";
  const [status, detail]: [RunStatus, string | undefined] = signal.aborted
    ? ["aborted", "止められました"]
    : trouble?.kind === "usage_limit"
      ? ["usage_limit", trouble.message]
      : paused
        ? ["aborted", PAUSED.message]
        : outOfTurns
          ? ["max_turns", `ターン数の上限（${maxTurns}）に達しました`]
          : trouble
            ? ["error", trouble.message]
            : finished
              ? ["done", undefined]
              : ["error", failure ?? end?.detail ?? `${label} の結果が届かないまま終わりました`];

  if (status !== "done" && draft.trim() !== "") {
    said = draft;
    request.onEvent({ kind: "text", text: draft });
  }
  return {
    status,
    detail: detail === undefined ? undefined : redact(detail),
    ...(status === "usage_limit" ? { limit: { message: redact(trouble!.message), resetsAt: trouble!.resetsAt } } : {}),
    ...(trouble ? { trouble: { ...trouble, message: redact(trouble.message) } } : {}),
    text: said,
    turns: prompts,
    usage,
    sessionId: conversation?.sessionId,
    durationMs: Date.now() - started,
    rounds: Math.max(rounds, prompts),
    made: [],
    unread: [...pending.values()],
    ...(paused ? { paused } : {}),
  };
}
