import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import type { Config } from "./config.ts";

type Window = { used_percentage: number; resets_at: number };
type Windows = { five_hour: Window; seven_day: Window };

// rate_limit_event の unifiedWindows は SDK の型に無いので、形を確かめてから使う。utilization は 0〜1。
function windowsOf(info: unknown): Windows | undefined {
  const unified = (info as { unifiedWindows?: Record<string, { utilization?: unknown; resetsAt?: unknown } | undefined> }).unifiedWindows;
  const read = (name: keyof Windows): Window | undefined => {
    const { utilization, resetsAt } = unified?.[name] ?? {};
    if (typeof utilization !== "number" || !Number.isFinite(utilization) || utilization < 0) return undefined;
    if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= 0) return undefined;
    return { used_percentage: Math.round(utilization * 10_000) / 100, resets_at: resetsAt };
  };
  const five_hour = read("five_hour");
  const seven_day = read("seven_day");
  return five_hour && seven_day ? { five_hour, seven_day } : undefined;
}

export type CamUsageSnapshot = {
  hook: HookCallback;
  observe: (rateLimitInfo: unknown) => void;
  flush: () => void;
};

// cam は setup-token のアカウントの使用率を statusline の写しから読むが、SDK で動かすと statusline が呼ばれないので、代わりに書く。
// 続きから動かすとアカウントが変わることがあるので、写しはセッションごとでなくアカウントごとに1つにする。
export function camUsageSnapshot(config: Config, launcher: string | undefined): CamUsageSnapshot | undefined {
  const { camHome, statuslineDir } = config;
  if (!camHome || !launcher || dirname(launcher) !== join(camHome, "bin")) return undefined;
  const profile = basename(launcher);
  // cam はこの前方一致でアカウントを見分けるので、symlink をたどった先のパスにしない。
  const projects = join(camHome, "profiles", profile, "projects") + sep;
  const dir = statuslineDir ?? join(camHome, "statusline");
  let session: { session_id: string; transcript_path: string } | undefined;
  let pending: Windows | undefined;

  const flush = () => {
    if (!pending || !session?.transcript_path.startsWith(projects) || !existsSync(session.transcript_path)) return;
    const rate_limits = pending;
    pending = undefined;
    const temporary = join(dir, `.cos-${profile}.${crypto.randomUUID()}.tmp`);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(temporary, JSON.stringify({ ...session, rate_limits }));
      renameSync(temporary, join(dir, `cos-${profile}.json`));
    } catch (error) {
      console.warn(`cam に渡す使用率を書けませんでした: ${String(error)}`);
      try {
        rmSync(temporary, { force: true });
      } catch {}
    }
  };

  return {
    hook: async (input) => {
      session = { session_id: input.session_id, transcript_path: input.transcript_path };
      return {};
    },
    observe: (rateLimitInfo) => {
      pending = windowsOf(rateLimitInfo) ?? pending;
      flush();
    },
    flush,
  };
}
