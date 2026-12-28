import { join } from "node:path";

export function workRoot(space: string): string {
  return join(space, "work");
}

export function workDir(space: string, agentType: string, agentId: string): string {
  return join(workRoot(space), agentType, agentId);
}
