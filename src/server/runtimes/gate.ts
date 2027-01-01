// ほかのプロバイダーの道具の呼び出しを、claude に掛けるのと同じ hook に通す。確かめられないものは断る。
import type { HookJSONOutput, Options } from "@anthropic-ai/claude-agent-sdk";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { hookEventsOf } from "../agents.ts";
import { sessionOptions, type TurnRequest } from "../claude.ts";
import type { Config } from "../config.ts";
import { isInside } from "../paths.ts";
import type { ClaudeCall, DeskTool, Ruling, ToolCall, Translation } from "./types.ts";

const text = z.string().min(1);
const path = z.string().refine(isAbsolute);
const number = z.number().optional();

// hook は知らない項目を見ないので、項目が多い呼び出しは断る。見ない項目で操作が変わることを防ぐ。
const SHAPES: Record<string, z.ZodType> = {
  Bash: z.strictObject({ command: text, timeout: number, description: z.string().optional() }),
  Read: z.strictObject({ file_path: path, offset: number, limit: number }),
  Write: z.strictObject({ file_path: path, content: z.string() }),
  Edit: z.strictObject({ file_path: path, old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() }),
  NotebookEdit: z.strictObject({ notebook_path: path, new_source: z.string() }),
  Glob: z.strictObject({ pattern: text, path: path.optional() }),
  Grep: z.strictObject({ pattern: text, path: path.optional(), glob: z.string().optional() }),
  WebSearch: z.strictObject({ query: text }),
  WebFetch: z.strictObject({ url: text, prompt: z.string().optional() }),
};

const HOOK_TIMEOUT_S = 600;

type Check = { matcher?: string; timeout?: number; run: (input: object, signal: AbortSignal) => Promise<HookJSONOutput> };
type Verdict = { deny: string } | { input?: Record<string, unknown> };

const refused = (reason: string): Ruling => ({ allow: false, reason: `CoS の決まりで止めました: ${reason}` });

function verdictOf(output: HookJSONOutput): Verdict {
  const found = output as { async?: unknown; continue?: unknown; decision?: unknown; reason?: string; stopReason?: string; hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: Record<string, unknown> } };
  const ruled = found.hookSpecificOutput;
  const unknown = "hook が止めました";
  if (found.async !== undefined) return { deny: "後で答える hook は、このプロバイダーでは使えません" };
  if (found.continue === false) return { deny: found.stopReason ?? unknown };
  if (found.decision === "block") return { deny: found.reason ?? unknown };
  if (ruled?.permissionDecision !== undefined && ruled.permissionDecision !== "allow") return { deny: ruled.permissionDecisionReason ?? unknown };
  return { input: ruled?.updatedInput };
}

// 設定の bashGuard と、定義の hooks。Claude Code は失敗した hook を通すが、ここでは断る。
const commandHook = (command: string, env: Record<string, string | undefined>, space: string): Check["run"] => async (input, signal) => {
  const child = Bun.spawn(["/bin/sh", "-c", command], { cwd: space, env: { ...env, CLAUDE_PROJECT_DIR: space }, stdin: new Blob([JSON.stringify(input)]), stdout: "pipe", stderr: "pipe", signal, killSignal: "SIGKILL" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code === 2) return { decision: "block", reason: err.trim() };
  if (code !== 0) throw new Error(`hook が終了コード ${code} で終わりました`);
  return out.trim().startsWith("{") ? (JSON.parse(out) as HookJSONOutput) : {};
};

function checksOf(options: Options, space: string): Check[] {
  const inProcess = (options.hooks?.PreToolUse ?? []).flatMap(({ matcher, timeout, hooks }) =>
    hooks.map((hook): Check => ({ matcher, timeout, run: (input, signal) => hook(input as never, (input as { tool_use_id: string }).tool_use_id, { signal }) })),
  );
  const settings = typeof options.settings === "object" ? (options.settings.hooks?.PreToolUse ?? []) : [];
  const commands = settings.flatMap(({ matcher, hooks }) =>
    hooks.map((hook): Check => ({
      matcher,
      timeout: "timeout" in hook ? (hook.timeout as number | undefined) : undefined,
      run: hook.type === "command" ? commandHook(hook.command, options.env ?? {}, space) : async () => ({ decision: "block", reason: "コマンドでない hook は、このプロバイダーでは使えません" }),
    })),
  );
  return [...inProcess, ...commands];
}

// Claude Code と同じ当て方。英数字と区切りだけなら名前の並び、ほかは前後を固定しない正規表現。
// https://code.claude.com/docs/en/hooks.md#matcher-patterns
const NAMES_ONLY = /^[\w\s,|-]+$/;

function matches(matcher: string | undefined, tool: string): boolean {
  if (matcher === undefined || matcher === "" || matcher === "*") return true;
  return NAMES_ONLY.test(matcher) ? matcher.split(/[|,]/).some((name) => name.trim() === tool) : new RegExp(matcher).test(tool);
}

const MEMORY_TOOLS: ReadonlySet<string> = new Set(["Read", "Write", "Edit"]);

// 定義の tools と disallowedTools は claude が道具を絞る所なので、ここで掛ける。claude に渡す差し替えた定義があれば、そちらを見る。
// "Bash(git *)" のような中身の指定は掛けられないので、tools では許さず、disallowedTools では道具ごと断る。
function listedBy(options: Options, request: TurnRequest): (tool: string, path?: unknown) => boolean {
  const agent = request.policy.agents.find((candidate) => candidate.name === request.bot);
  const { tools, disallowedTools } = options.agents?.[request.bot] ?? agent ?? {};
  const { memoryDir } = request.policy.of(request.bot);
  return (tool, path) => {
    const server = tool.startsWith("mcp__") ? tool.split("__").slice(0, 2).join("__") : undefined;
    const names = (entry: string) => entry === "*" || entry === tool || (server !== undefined && (entry === server || entry === `${server}__*`));
    if (disallowedTools?.some((entry) => names(entry.replace(/\(.*$/s, "")))) return false;
    // 記憶のある定義には、claude が記憶の読み書きの道具を足す。
    const remembering = memoryDir !== undefined && MEMORY_TOOLS.has(tool) && typeof path === "string" && isInside(memoryDir, path, memoryDir);
    return remembering || tools === undefined || tools.some(names);
  };
}

export const definitionAllows = (config: Config, request: TurnRequest) => {
  const listed = listedBy(sessionOptions(config, undefined, request), request);
  const { memoryDir } = request.policy.of(request.bot);
  // 記憶だけに使える道具も渡す。書ける場所は、呼び出しのたびに見る。
  return (tool: string) => listed(tool) || (memoryDir !== undefined && listed(tool, memoryDir));
};

async function within(check: Check, input: object, signal: AbortSignal): Promise<Verdict> {
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(), (check.timeout ?? HOOK_TIMEOUT_S) * 1000);
  const either = AbortSignal.any([signal, late.signal]);
  const { promise: gone, reject } = Promise.withResolvers<never>();
  const onAbort = () => reject(new Error("判定が時間内に終わりませんでした"));
  either.addEventListener("abort", onAbort, { once: true });
  try {
    either.throwIfAborted();
    return verdictOf(await Promise.race([check.run(input, either), gone]));
  } catch (error) {
    return { deny: `判定に失敗しました（${String(error).slice(0, 200)}）` };
  } finally {
    clearTimeout(timer);
    either.removeEventListener("abort", onAbort);
  }
}

export type Gate = { shellEnv: Record<string, string>; judge: (call: ToolCall, signal: AbortSignal) => Promise<Ruling> };

// 番ごとに1回作る。同じ理由で止めた回数を、その番の中で数える。
export function providerGate(config: Config, request: TurnRequest, { tools, desk, canRewrite }: { tools: Translation; desk: DeskTool[]; canRewrite: boolean }): Gate {
  const options = sessionOptions(config, undefined, request);
  const { bot, policy } = request;
  const agent = policy.agents.find((candidate) => candidate.name === bot);
  // 差し替えていない定義の hooks は claude がファイルから読むので、ここでは掛けられない。差し替えた定義でも、掛けるのは PreToolUse だけ。
  const events = agent ? hookEventsOf(agent) : [];
  const unreadable = events.length > 0 && (options.agents?.[bot] === undefined || events.some((event) => event !== "PreToolUse"));
  const listed = listedBy(options, request);
  const checks = checksOf(options, config.space);
  const shellEnv = Object.fromEntries(Object.entries(options.env ?? {}).filter((entry): entry is [string, string] => /^(COS_CONFINE_|CLAUDE_CODE_SHELL)/.test(entry[0]) && entry[1] !== undefined));

  const translate = (call: ToolCall): ClaudeCall[] | string => {
    const own = desk.find(({ name }) => name === call.name);
    if (own) return own.accepts(call.input) ? [{ tool: own.name, input: call.input as Record<string, unknown>, cwd: call.cwd }] : `${call.name} の引数を読み取れません`;
    const read = Object.hasOwn(tools, call.name) ? tools[call.name] : undefined;
    if (!read) return `${call.name.slice(0, 80)} は、このプロバイダーで使える道具の表にありません`;
    const calls = read(call);
    const known = calls?.every((each) => Object.hasOwn(SHAPES, each.tool) && SHAPES[each.tool]!.safeParse(each.input).success && (each.cwd === undefined || isAbsolute(each.cwd)));
    return calls && calls.length > 0 && known ? calls : `${call.name.slice(0, 80)} の呼び出しを読み取れません`;
  };

  const judge = async (call: ToolCall, signal: AbortSignal): Promise<Ruling> => {
    if (unreadable) return refused(`${bot} の定義の hooks は、このプロバイダーでは掛けられません`);
    const calls = translate(call);
    if (typeof calls === "string") return refused(calls);
    let rewritten = false;
    const passed: ClaudeCall[] = [];
    for (const each of calls) {
      if (!listed(each.tool, each.input.file_path)) return refused(`${bot} の定義では ${each.tool} を使えません`);
      const input = { hook_event_name: "PreToolUse", session_id: "", transcript_path: "", tool_use_id: crypto.randomUUID(), agent_type: bot, tool_name: each.tool, tool_input: each.input, cwd: each.cwd ?? config.space };
      const verdicts = await Promise.all(checks.filter(({ matcher }) => matches(matcher, each.tool)).map((check) => within(check, input, signal)));
      const denied = verdicts.find((verdict): verdict is { deny: string } => "deny" in verdict);
      // hook の理由は、書き出しを持っている。
      if (denied) return { allow: false, reason: denied.deny };
      const changed = verdicts.flatMap((verdict) => ("input" in verdict && verdict.input ? [verdict.input] : []));
      if (changed.length > 1 || (changed.length > 0 && !canRewrite)) return refused("この操作は入力の差し替えが要りますが、このプロバイダーでは差し替えられません");
      rewritten ||= changed.length > 0;
      passed.push({ ...each, input: changed[0] ?? each.input });
    }
    if (signal.aborted) return refused("止められました");
    return { allow: true, calls: passed, ...(rewritten ? { rewritten } : {}) };
  };

  return {
    shellEnv,
    judge: (call, signal) => judge(call, signal).catch((error: unknown) => refused(`判定に失敗しました（${String(error).slice(0, 200)}）`)),
  };
}
