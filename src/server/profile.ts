import { existsSync } from "node:fs";
import { join } from "node:path";
import type { LimitInfo } from "../shared/protocol.ts";
import type { Config } from "./config.ts";

type ProfileChoice =
  | { ok: true; profile: string; launcher?: string }
  | { ok: false; limit: LimitInfo };

type CamAccount = { name: string; status: string; five_hour: number | null; seven_day: number | null };
type CamUsage = {
  accounts?: CamAccount[];
  best: string | null;
  choice: string;
  next_available: number | null;
};

export function parseCamUsage(json: string): { best?: string; nextAvailable?: number; choice: string } {
  const parsed = JSON.parse(json) as CamUsage;
  if (typeof parsed.choice !== "string") throw new Error("cam usage --json に choice がありません");
  return {
    best: parsed.choice === "none" ? undefined : (parsed.best ?? undefined),
    nextAvailable: parsed.next_available ?? undefined,
    choice: parsed.choice,
  };
}

// 使用率は bot が動いた後にしか上がらない。同時に立てた bot が1つのアカウントに集まらないよう、いま動いている数を足して比べる。
const PER_BOT_PERCENT = 10;
const WEEKLY_CEILING = 90;
// cam が返らないと、返事も bot も始まらないまま、止めることもできない。
const CAM_TIMEOUT_MS = 60_000;

export function leastBusy(json: string, load: ReadonlyMap<string, number>): string | undefined {
  const { best } = parseCamUsage(json);
  if (!best) return undefined;
  const accounts = (JSON.parse(json) as CamUsage).accounts ?? [];
  const cost = (account: CamAccount) => (account.five_hour ?? 100) + (load.get(account.name) ?? 0) * PER_BOT_PERCENT;
  const usable = accounts.filter((account) => account.name === best || (account.status === "ok" && cost(account) < 100 && (account.seven_day ?? 100) < WEEKLY_CEILING));
  return usable.sort((a, b) => cost(a) - cost(b))[0]?.name ?? best;
}

export async function chooseProfile(config: Config, load: ReadonlyMap<string, number> = new Map(), timeoutMs = CAM_TIMEOUT_MS): Promise<ProfileChoice> {
  // cam を使わないときは、PATH の claude のログインをそのまま使う。無ければ SDK に入っている物が動く。
  if (!config.camHome) return { ok: true, profile: "claude", launcher: config.claude ?? Bun.which("claude") ?? undefined };
  if (config.fixedProfile) return launcherOf(config.camHome, config.fixedProfile);

  const proc = Bun.spawn([join(config.camHome, "bin", "cam"), "usage", "--json"], { stdout: "pipe", stderr: "pipe" });
  // 終了させても、cam が立てた子が出力を開いたままだと読み終わらないので、待つ側でも打ち切る。
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    proc.kill("SIGKILL");
    expired.reject(new Error(`cam usage --json が${Math.round(timeoutMs / 1000)}秒で返りませんでした`));
  }, timeoutMs);
  const [out, err, code] = await Promise.race([
    Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]),
    expired.promise,
  ]).finally(() => clearTimeout(timer));
  if (code !== 0) throw new Error(`cam usage --json が失敗しました（終了コード ${code}）: ${err.trim().slice(0, 300)}`);

  const usage = parseCamUsage(out);
  if (!usage.best) {
    return {
      ok: false,
      limit: {
        resetsAt: usage.nextAvailable,
        message: "どのアカウントも利用枠が尽きています",
      },
    };
  }
  return launcherOf(config.camHome, leastBusy(out, load) ?? usage.best);
}

function launcherOf(camHome: string, profile: string): ProfileChoice {
  const launcher = join(camHome, "bin", profile);
  if (!existsSync(launcher)) throw new Error(`cam の起動用コマンドがありません: ${launcher}`);
  return { ok: true, profile, launcher };
}
