import type { LogEvent, StreamEvent, ToolDetail } from "../shared/protocol.ts";

export const BRIEF_CHARS = 120;

function shorten(value: unknown): unknown {
  if (typeof value === "string") return value.length > BRIEF_CHARS ? value.slice(0, BRIEF_CHARS).replace(/[\uD800-\uDBFF]$/, "") : value;
  if (Array.isArray(value)) {
    const items = value.map(shorten);
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value).map(([key, item]) => [key, item, shorten(item)] as const);
  return entries.some(([, before, after]) => before !== after) ? Object.fromEntries(entries.map(([key, , after]) => [key, after])) : value;
}

export function briefEvent(event: StreamEvent): StreamEvent {
  if (event.kind === "tool_result") return event.output.length > BRIEF_CHARS ? { ...event, output: "", omitted: true } : event;
  if (event.kind !== "tool_call") return event;
  const input = shorten(event.input);
  return input === event.input ? event : { ...event, input, omitted: true };
}

export function toolDetail(events: readonly LogEvent[], toolId: string): ToolDetail | undefined {
  const call = events.findLast((event) => event.kind === "tool_call" && event.id === toolId);
  if (call?.kind !== "tool_call") return undefined;
  const result = events.findLast((event) => event.kind === "tool_result" && event.id === toolId);
  return { input: call.input, ...(result?.kind === "tool_result" ? { output: result.output } : {}) };
}
