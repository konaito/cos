import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import type { Grant, Policy } from "./access.ts";
import { ALREADY_TAKEN, type Claims } from "./claims.ts";
import { looseCommands, parseSimpleCommands, programOf, TEXT_COMMANDS } from "./commands.ts";
import { commandOf, denyFixable, showInstead } from "./hooks.ts";
import { publicLeak } from "./leaks.ts";
import { ownedName, writableRepo } from "./owners.ts";
import type { Tracker } from "./settings.ts";
import type { World } from "./world.ts";

// issue の担当を取る外の CLI（設定の tracker）。設定が無ければ、担当のコマンドは出てこない。
export const trackerForms = (tracker: Tracker, owner = "<持ち主>") => ({
  claim: `bun ${tracker.script} claim ${owner}/<repo>#<番号>`,
  note: `bun ${tracker.script} note ${owner}/<repo>#<番号> '<文>'`,
});

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function mentionOf(tracker: Tracker): RegExp {
  const names = [programOf(tracker.script), ...tracker.aliases].map((name) => escaped(name.replace(/\.ts$/, "")));
  return new RegExp(`\\b(${names.join("|")})\\.ts(?![\\w.-])|scripts/(${names.join("|")})(?![\\w.-])`);
}

const RUNNERS = new Set(["bun", "bunx", "node", "deno", "npx", "tsx", "bash", "sh", "zsh", "source", "."]);
const HARMLESS = new Set([...TEXT_COMMANDS, "git", "gh"]);

function runsTracker(command: string, tracker: Tracker): number {
  const MENTION = mentionOf(tracker);
  if (!MENTION.test(command)) return 0;
  return looseCommands(command).filter(([path = "", ...args]) => {
    const name = programOf(path);
    if (name === "find") return args.some((arg) => RUNNERS.has(programOf(arg)));
    if (HARMLESS.has(name)) return false;
    if (MENTION.test(path) || path.startsWith("$")) return true;
    return RUNNERS.has(name) && (args.length === 0 || args.some((arg) => MENTION.test(arg) || arg.includes("$")));
  }).length;
}

function verbsOf(reach: Grant["tracker"], tracker: Tracker): ReadonlySet<string> {
  return new Set(reach === "none" ? [] : reach === "claim" ? ["claim", "note", ...tracker.reads] : tracker.reads);
}

type Target = { repo: string; number: number };
type TrackerCall = { kind: "none" } | { kind: "denied"; reason: string } | { kind: "read" } | ({ kind: "claim" } & Target) | ({ kind: "note"; text: string } & Target);

function readTracker(command: string, bot: string | undefined, verbs: ReadonlySet<string>, tracker: Tracker, world: World): TrackerCall {
  const forms = trackerForms(tracker, world.github.owner);
  const running = runsTracker(command, tracker);
  if (running === 0) return { kind: "none" };
  const denied = (reason: string): TrackerCall => ({ kind: "denied", reason });
  if (verbs.size === 0) return denied(`${bot ?? "この bot"} は担当の台帳（${tracker.script}）を使えません`);

  const parsed = parseSimpleCommands(command);
  if ("unreadable" in parsed) return denied(`台帳のコマンドに${parsed.unreadable}があります。変数や置換のない形で実行してください（形を直す）`);
  const calls = parsed.segments.filter(([name, script]) => name === "bun" && script === tracker.script);
  if (calls.length !== running) return denied(`台帳のコマンドは bun ${tracker.script} <コマンド> の形で実行してください（形を直す）`);
  for (const [, , verb = ""] of calls) {
    if (!verbs.has(verb)) return denied(`${bot} が使える台帳のコマンドは ${[...verbs].join("、")} だけです（${verb || "コマンド無し"} は使えません）`);
  }
  const [, , verb = "", ...args] = calls[0]!;
  if (calls.every((call) => tracker.reads.includes(call[2]!))) return { kind: "read" };

  const form = calls.some((call) => call[2] === "claim") ? forms.claim : forms.note;
  if (parsed.segments.length !== 1) return denied(`担当と記録は、単独のコマンドで実行してください（形を直す: ${form}）`);
  const [ref = "", ...rest] = args;
  const match = /^([\w-]+\/[\w.-]+)#([1-9]\d*)$/.exec(ref);
  if (!match || ownedName(match[1]!, world.github) === undefined || rest.some((arg) => arg.startsWith("-"))) return denied(`${verb} の形が違います（形を直す: ${form}）`);
  const target = { repo: match[1]!, number: Number(match[2]) };
  if (verb === "claim") return rest.length === 0 ? { kind: "claim", ...target } : denied(`claim の形が違います（形を直す: ${form}）`);
  const text = rest.join(" ").trim();
  return text === "" ? denied(`記録の文がありません（形を直す: ${form}）`) : { kind: "note", text, ...target };
}

// gh で付けた担当は台帳の控えに載らず、1通が終わっても外れない。
export function assignsByHand(command: string): boolean {
  return looseCommands(command).some(([path = "", ...args]) => {
    if (programOf(path) !== "gh" || !args.includes("issue")) return false;
    return args.some((arg) => /^(-a.*|--(add-|remove-)?assignee(=.*)?)$/.test(arg));
  });
}

async function targetViolation(call: Target & { text?: string }, world: World): Promise<string | undefined> {
  const facts = await writableRepo(call.repo, world);
  if (typeof facts === "string") return facts;
  if (call.text === undefined || facts.visibility === "PRIVATE") return undefined;
  const leak = await publicLeak([], call.text, world);
  return leak ? `${call.repo} は public です。記録の文を確認したところ、${leak}` : undefined;
}

// 柵の無い bot には何も止めない。担当だけは、1通が終わったら外せるように、決まった形ならサーバーが取る。ほかの形はそのまま動く。
export function serveClaims(tracker: Tracker | undefined, claims: Claims | undefined, self?: string): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash" || tracker === undefined || !claims) return {};
    const parsed = parseSimpleCommands(commandOf(input.tool_input));
    if ("unreadable" in parsed || parsed.segments.length !== 1) return {};
    const [name, script, verb, ref = "", ...rest] = parsed.segments[0]!;
    const match = /^([\w-]+\/[\w.-]+)#([1-9]\d*)$/.exec(ref);
    if (name !== "bun" || script !== tracker.script || verb !== "claim" || !match || rest.length > 0) return {};
    const { code, text } = await claims.claim(match[1]!, Number(match[2]), input.agent_id ?? self);
    if (code === 0) return showInstead(input.tool_input as object, text);
    const what = code === ALREADY_TAKEN ? "この issue の仕事には触らず、すでに担当者がいると報告して終えてください" : "担当を取れないまま着手しないでください";
    return showInstead(input.tool_input as object, `担当を取れませんでした。${what}\n${text.slice(0, 300)}`);
  };
}

export function guardTracker(policy: Policy, tracker: Tracker | undefined, claims: Claims | undefined, world: World, self?: string): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash" || tracker === undefined) return {};
    const command = commandOf(input.tool_input);
    try {
      if (policy.is(input.agent_type, "implement") && assignsByHand(command)) return denyFixable(`issue の担当は gh で付け外ししないでください。取るには ${trackerForms(tracker, world.github.owner).claim} を使ってください（形を直す）。外すのはサーバーが行います`);
      const call = readTracker(command, input.agent_type, verbsOf(policy.of(input.agent_type).tracker, tracker), tracker, world);
      if (call.kind === "denied") return denyFixable(call.reason);
      if (call.kind === "none" || call.kind === "read") return {};
      const reason = await targetViolation(call, world);
      if (reason) return denyFixable(reason);
      if (call.kind === "note") return {};

      if (!claims) return denyFixable("担当を記録する仕組みがないので、担当を取れません");
      const { code, text } = await claims.claim(call.repo, call.number, input.agent_id ?? self);
      if (code === ALREADY_TAKEN) return denyFixable(`${text}。この issue の仕事には触らず、すでに担当者がいると報告して終えてください`);
      if (code !== 0) return denyFixable(`担当を取れませんでした（${text.slice(0, 300)}）。担当を取れないまま着手しないでください`);
      // 担当はここでサーバーが取り終えている。bot のシェルでもう一度取ると、止めた後に走り残って付け直すことがある。
      return showInstead(input.tool_input as object, text);
    } catch (error) {
      return denyFixable(`台帳のコマンドを実行してよいか確認できませんでした（${String(error).slice(0, 200)}）`);
    }
  };
}
