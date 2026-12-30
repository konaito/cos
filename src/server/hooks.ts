import type { HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";

export const commandOf = (toolInput: unknown) => String((toolInput as { command?: unknown }).command ?? "");

export function writeTarget(toolInput: unknown): string {
  const input = toolInput as { file_path?: unknown; notebook_path?: unknown };
  return String(input.file_path ?? input.notebook_path ?? "");
}

export function deny(reason: string): HookJSONOutput {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `CoS の決まりで止めた: ${reason}` } };
}

const GIVE_UP = "別の書き方で回避せず、できなかったこととして報告する";
export const denyFinal = (reason: string) => deny(`${reason}。${GIVE_UP}`);
export const denyFixable = (reason: string) => deny(`${reason}。形を直せと書いてあるとき以外は、${GIVE_UP}`);

// どの bot にも掛ける4つの柵が断る文。
function refuse(reason: string): HookJSONOutput {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `CoS の決まりで止めました: ${reason}` } };
}

const PLEASE_GIVE_UP = "別の書き方で回避せず、できなかったこととして報告してください";
export const refuseFinal = (reason: string) => refuse(`${reason}。${PLEASE_GIVE_UP}`);
export const refuseFixable = (reason: string) => refuse(`${reason}。形を直すように書いてあるとき以外は、${PLEASE_GIVE_UP}`);

export function showInstead(toolInput: object, text: string): HookJSONOutput {
  return {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { ...toolInput, command: `printf '%s\\n' '${text.replaceAll("'", `'\\''`)}'` } },
  };
}
