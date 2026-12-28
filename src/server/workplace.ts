import { join } from "node:path";

export function workRoot(space: string): string {
  return join(space, "work");
}

export function workDir(space: string, agentType: string, agentId: string): string {
  return join(workRoot(space), agentType, agentId);
}

// 検証の worktree を作った bot の控え。サーバーが落ちた後に、残った worktree を見分ける。
export function runningDir(home: string): string {
  return join(home, "running");
}

export function verifyWorktreeName(number: string, id: string): string {
  return `verify-${number}-${id}`;
}

export function verifyWorktreeOf(name: string): string | undefined {
  return /^verify-\d+-([\w-]+)$/.exec(name)?.[1];
}
