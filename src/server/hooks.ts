import type { HookCallback, HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";

export const commandOf = (toolInput: unknown) => String((toolInput as { command?: unknown }).command ?? "");

export function writeTarget(toolInput: unknown): string {
  const input = toolInput as { file_path?: unknown; notebook_path?: unknown };
  return String(input.file_path ?? input.notebook_path ?? "");
}

export function deny(reason: string): HookJSONOutput {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `CoS の決まりで止めました: ${reason}` } };
}

// 理由の文にこの印があれば、bot は直して打ち直してよい。無ければ、その操作はできない。
const RETRY_MARK = "（形を直す";
export const RETRY_LIMIT = 3;
const GIVE_UP = "止めたのはこの操作だけです。別の書き方で回避せず、この操作が無くても進められる分を進めてから、できなかったこととして報告してください";
const RETRY = "書いてあるとおりに直して自分で打ち直し、仕事を続けてください。直しても通らないときは、できなかったこととして報告してください";
export const denyFinal = (reason: string) => deny(`${reason}。${GIVE_UP}`);
export const denyFixable = (reason: string) => (reason.includes(RETRY_MARK) ? deny(`${reason}。${RETRY}`) : denyFinal(reason));

export const refuseFinal = denyFinal;
export const refuseFixable = denyFixable;

// 同じ理由かは、パスやブランチの名前などの ASCII を除いた文で見る。
export function capRetries(hook: HookCallback, counts: Map<string, number>): HookCallback {
  return async (input, toolUseId, options) => {
    const output = await hook(input, toolUseId, options);
    const ruling = "hookSpecificOutput" in output ? output.hookSpecificOutput : undefined;
    if (input.hook_event_name !== "PreToolUse" || ruling?.hookEventName !== "PreToolUse" || ruling.permissionDecision !== "deny") return output;
    const reason = ruling.permissionDecisionReason ?? "";
    if (!reason.includes(RETRY_MARK)) return output;
    const key = `${input.agent_id ?? ""}\n${reason.replace(/[!-~]+/g, "")}`;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    if (count < RETRY_LIMIT) return output;
    return { hookSpecificOutput: { ...ruling, permissionDecisionReason: `${reason}。ただし同じ理由で${RETRY_LIMIT}回以上止めたので、もう打ち直さないでください。${GIVE_UP}` } };
  };
}

export function showInstead(toolInput: object, text: string): HookJSONOutput {
  return {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { ...toolInput, command: `printf '%s\\n' '${text.replaceAll("'", `'\\''`)}'` } },
  };
}
