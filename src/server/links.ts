import type { SessionLink } from "../shared/protocol.ts";
import { checkSession, resumeCommand } from "./transcript.ts";

export async function linkOf(space: string, sessionId: string | undefined): Promise<SessionLink> {
  if (sessionId === undefined) return { state: "none" };
  const found = await checkSession(sessionId, space);
  if (found.state === "present") return { state: "present", sessionId, command: resumeCommand(space, sessionId) };
  if (found.state === "missing") return { state: "missing", sessionId };
  return { state: "unreadable", sessionId, reason: found.reason };
}

// 続きを頼めない理由。Claude Code に渡すと、記録が無いときはエラーで終わり、新しいセッションにはならない。
export function blockedBy(link: SessionLink): string | undefined {
  if (link.state === "missing") return `Claude Codeの記録（${link.sessionId}）が見つからないので、続きを始めません。続きは新しい会話で頼んでください`;
  if (link.state === "unreadable") return `Claude Codeの記録（${link.sessionId}）を読み込めないので、続きを始めません。${link.reason}`;
  return undefined;
}
