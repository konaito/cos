import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import type { Grant, Policy } from "./access.ts";
import { ownedName, publicLeak, writableRepo, type World } from "./authority.ts";
import { ALREADY_TAKEN, type Claims } from "./claims.ts";
import { looseCommands, TEXT_COMMANDS } from "./devguard.ts";
import { parseSimpleCommands } from "./readonly.ts";
import type { Tracker } from "./settings.ts";

// issue の担当を取る外の CLI（設定の tracker）。設定が無ければ、担当のコマンドは出てこない。
export const trackerForms = (tracker: Tracker, owner = "<持ち主>") => ({
  claim: `bun ${tracker.script} claim ${owner}/<repo>#<番号>`,
  note: `bun ${tracker.script} note ${owner}/<repo>#<番号> '<文>'`,
});

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function mentionOf(tracker: Tracker): RegExp {
  const names = [tracker.script.split("/").at(-1)!, ...tracker.aliases].map((name) => escaped(name.replace(/\.ts$/, "")));
  return new RegExp(`\\b(${names.join("|")})\\.ts(?![\\w.-])|scripts/(${names.join("|")})(?![\\w.-])`);
}

const RUNNERS = new Set(["bun", "bunx", "node", "deno", "npx", "tsx", "bash", "sh", "zsh", "source", "."]);
const HARMLESS = new Set([...TEXT_COMMANDS, "git", "gh"]);
const base = (path: string) => path.split("/").at(-1)!;

function runsTracker(command: string, tracker: Tracker): number {
  const MENTION = mentionOf(tracker);
  if (!MENTION.test(command)) return 0;
  return looseCommands(command).filter(([path = "", ...args]) => {
    const name = base(path);
    if (name === "find") return args.some((arg) => RUNNERS.has(base(arg)));
    if (HARMLESS.has(name)) return false;
    if (MENTION.test(path) || path.startsWith("$")) return true;
    return RUNNERS.has(name) && (args.length === 0 || args.some((arg) => MENTION.test(arg) || arg.includes("$")));
  }).length;
}

export function verbsOf(reach: Grant["tracker"], tracker: Tracker): ReadonlySet<string> {
  return new Set(reach === "none" ? [] : reach === "claim" ? ["claim", "note", ...tracker.reads] : tracker.reads);
}

type Target = { repo: string; number: number };
export type TrackerCall = { kind: "none" } | { kind: "denied"; reason: string } | { kind: "read" } | ({ kind: "claim" } & Target) | ({ kind: "note"; text: string } & Target);

export function readTracker(command: string, bot: string | undefined, verbs: ReadonlySet<string>, tracker: Tracker, world: World): TrackerCall {
  const forms = trackerForms(tracker, world.github.owner);
  const running = runsTracker(command, tracker);
  if (running === 0) return { kind: "none" };
  const denied = (reason: string): TrackerCall => ({ kind: "denied", reason });
  if (verbs.size === 0) return denied(`${bot ?? "この bot"} は担当の台帳（${tracker.script}）を使わない`);

  const parsed = parseSimpleCommands(command);
  if ("unreadable" in parsed) return denied(`台帳のコマンドに${parsed.unreadable}がある。変数や置換の無い形で打つ`);
  const calls = parsed.segments.filter(([name, script]) => name === "bun" && script === tracker.script);
  if (calls.length !== running) return denied(`台帳は bun ${tracker.script} <コマンド> の形で打つ`);
  for (const [, , verb = ""] of calls) {
    if (!verbs.has(verb)) return denied(`${bot} が使える台帳のコマンドは ${[...verbs].join("、")} だけ（${verb || "コマンド無し"} は使えない）`);
  }
  const [, , verb = "", ...args] = calls[0]!;
  if (calls.every((call) => tracker.reads.includes(call[2]!))) return { kind: "read" };

  const form = calls.some((call) => call[2] === "claim") ? forms.claim : forms.note;
  if (parsed.segments.length !== 1) return denied(`担当と記録は、単独のコマンドで打つ（形を直す: ${form}）`);
  const [ref = "", ...rest] = args;
  const match = /^([\w-]+\/[\w.-]+)#([1-9]\d*)$/.exec(ref);
  if (!match || ownedName(match[1]!, world.github) === undefined || rest.some((arg) => arg.startsWith("-"))) return denied(`${verb} の形が違う（形を直す: ${form}）`);
  const target = { repo: match[1]!, number: Number(match[2]) };
  if (verb === "claim") return rest.length === 0 ? { kind: "claim", ...target } : denied(`claim の形が違う（形を直す: ${form}）`);
  const text = rest.join(" ").trim();
  return text === "" ? denied(`記録の文が無い（形を直す: ${form}）`) : { kind: "note", text, ...target };
}

// gh で付けた担当は台帳の控えに載らず、1通が終わっても外れない。
export function assignsByHand(command: string): boolean {
  return looseCommands(command).some(([path = "", ...args]) => {
    if (base(path) !== "gh" || !args.includes("issue")) return false;
    return args.some((arg) => /^(-a.*|--(add-|remove-)?assignee(=.*)?)$/.test(arg));
  });
}

async function targetViolation(call: Target & { text?: string }, world: World): Promise<string | undefined> {
  const facts = await writableRepo(call.repo, world);
  if (typeof facts === "string") return facts;
  if (call.text === undefined || facts.visibility === "PRIVATE") return undefined;
  const leak = await publicLeak([], call.text, world);
  return leak ? `${call.repo} は public で、記録の文に ${leak}` : undefined;
}

const deny = (reason: string) => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse" as const,
    permissionDecision: "deny" as const,
    permissionDecisionReason: `CoS の決まりで止めた: ${reason}。形を直せと書いてあるとき以外は、別の書き方で回避せず、できなかったこととして報告する`,
  },
});

export function guardTracker(policy: Policy, tracker: Tracker | undefined, claims: Claims | undefined, world: World, self?: string): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash" || tracker === undefined) return {};
    const toolInput = input.tool_input as { command?: unknown };
    const command = String(toolInput.command ?? "");
    try {
      if (policy.is(input.agent_type, "implement") && assignsByHand(command)) return deny(`issue の担当は gh で付け外ししない。取るのは ${trackerForms(tracker, world.github.owner).claim}（形を直す）。外すのはサーバーがする`);
      const call = readTracker(command, input.agent_type, verbsOf(policy.of(input.agent_type).tracker, tracker), tracker, world);
      if (call.kind === "denied") return deny(call.reason);
      if (call.kind === "none" || call.kind === "read") return {};
      const reason = await targetViolation(call, world);
      if (reason) return deny(reason);
      if (call.kind === "note") return {};

      if (!claims) return deny("担当を控える所が無いので、担当を取れない");
      const { code, text } = await claims.claim(call.repo, call.number, input.agent_id ?? self);
      if (code === ALREADY_TAKEN) return deny(`${text}。この issue の仕事には触らず、担当がいたと報告して終える`);
      if (code !== 0) return deny(`担当を取れなかった（${text.slice(0, 300)}）。担当を取れないまま着手しない`);
      // 担当はここでサーバーが取り終えている。bot のシェルでもう一度取ると、止めた後に走り残って付け直すことがある。
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          updatedInput: { ...toolInput, command: `printf '%s\\n' '${text.replaceAll("'", `'\\''`)}'` },
        },
      };
    } catch (error) {
      return deny(`台帳のコマンドを通してよいかを確かめられなかった（${String(error).slice(0, 200)}）`);
    }
  };
}
