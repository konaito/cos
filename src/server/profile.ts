import { existsSync } from "node:fs";
import { join } from "node:path";
import type { LimitInfo } from "../shared/protocol.ts";
import type { Config } from "./config.ts";

export type ProfileChoice =
  | { ok: true; profile: string; launcher?: string }
  | { ok: false; limit: LimitInfo };

type CamUsage = {
  best: string | null;
  choice: string;
  next_available: number | null;
};

export function parseCamUsage(json: string): { best?: string; nextAvailable?: number; choice: string } {
  const parsed = JSON.parse(json) as CamUsage;
  if (typeof parsed.choice !== "string") throw new Error("cam usage --json に choice が無い");
  return {
    best: parsed.choice === "none" ? undefined : (parsed.best ?? undefined),
    nextAvailable: parsed.next_available ?? undefined,
    choice: parsed.choice,
  };
}

export async function chooseProfile(config: Config): Promise<ProfileChoice> {
  // cam を使わないときは、PATH の claude のログインをそのまま使う。無ければ SDK に入っている物が動く。
  if (!config.camHome) return { ok: true, profile: "claude", launcher: config.claude ?? Bun.which("claude") ?? undefined };
  if (config.fixedProfile) return launcherOf(config.camHome, config.fixedProfile);

  const proc = Bun.spawn([join(config.camHome, "bin", "cam"), "usage", "--json"], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`cam usage --json が失敗した（終了コード ${code}）: ${err.trim().slice(0, 300)}`);

  const usage = parseCamUsage(out);
  if (!usage.best) {
    return {
      ok: false,
      limit: {
        resetsAt: usage.nextAvailable,
        message: "どのアカウントも利用枠が尽きている",
      },
    };
  }
  return launcherOf(config.camHome, usage.best);
}

function launcherOf(camHome: string, profile: string): ProfileChoice {
  const launcher = join(camHome, "bin", profile);
  if (!existsSync(launcher)) throw new Error(`cam の起動用コマンドが無い: ${launcher}`);
  return { ok: true, profile, launcher };
}
