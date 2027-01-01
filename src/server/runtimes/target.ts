import { ENTRANCE_AGENT } from "../../shared/protocol.ts";
import type { Policy } from "../access.ts";
import type { Target } from "./types.ts";

export function targetOf(policy: Policy, bot: string): Target {
  if (bot === ENTRANCE_AGENT) return "entrance";
  const { fenced, research } = policy.of(bot);
  return research ? "research" : fenced ? "fenced" : "open";
}
