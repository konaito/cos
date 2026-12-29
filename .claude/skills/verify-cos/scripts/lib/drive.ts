import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { driveAttention } from "../features/attention.ts";
import { driveBots } from "../features/bots.ts";
import { driveChat } from "../features/chat.ts";
import { driveDelegation } from "../features/delegation.ts";
import { driveLimits } from "../features/limits.ts";
import { driveOpen } from "../features/open.ts";
import { drivePipeline } from "../features/pipeline.ts";
import { driveRecords } from "../features/records.ts";
import { driveRunning } from "../features/running.ts";
import { driveScroll } from "../features/scroll.ts";
import { driveSite } from "../features/site.ts";
import { NetworkWatch } from "./network.ts";
import { PAGE_DIAGNOSTICS } from "./page.ts";
import { readState } from "./place.ts";
import { die } from "./process.ts";
import { type Check, Run } from "./run.ts";
import { guard } from "./server.ts";

const FEATURE_ATTEMPTS = 2;

export const FEATURES = ["chat", "delegation", "limits", "bots", "running", "pipeline", "records", "open", "scroll", "site", "attention"] as const;

export type Feature = (typeof FEATURES)[number];

const DRIVERS: Record<Feature, (run: Run) => Promise<void>> = {
  chat: driveChat,
  delegation: driveDelegation,
  limits: driveLimits,
  bots: driveBots,
  running: driveRunning,
  pipeline: drivePipeline,
  records: driveRecords,
  open: driveOpen,
  scroll: driveScroll,
  site: driveSite,
  attention: driveAttention,
};

export async function drive(names: string[]): Promise<boolean> {
  const state = readState();
  guard(state);
  const features = names.length === 0 || names.includes("all") ? [...FEATURES] : names;
  const unknown = features.filter((name) => !(FEATURES as readonly string[]).includes(name));
  if (unknown.length > 0) die(`知らない機能: ${unknown.join(", ")}（使えるのは ${FEATURES.join(", ")}, all）`);

  const checks: Check[] = [];
  const retried: Array<{ feature: string; interfaceChanges: number; failedSteps: string[] }> = [];
  for (const feature of features as Feature[]) {
    for (let attempt = 1; ; attempt++) {
      const watch = new NetworkWatch();
      const run = new Run(state, feature);
      try {
        run.browser.viewport(1440, 900);
        await DRIVERS[feature](run);
      } catch (error) {
        run.check("最後まで通す", false, String(error));
        try {
          run.browser.screenshot("99-failed");
          run.check("外れたときのページの通信（診断）", false, JSON.stringify(run.browser.eval<unknown>(PAGE_DIAGNOSTICS)));
        } catch {
          console.log(`失敗した画面を撮れなかった（${feature}）`);
        }
      }
      const interfaceChanges = watch.stop();
      const failedSteps = run.checks.filter((check) => !check.ok).map((check) => check.step);
      const networkMoved = interfaceChanges > 0 || run.browser.networkErrors > 0;
      if (failedSteps.length > 0 && networkMoved && attempt < FEATURE_ATTEMPTS) {
        console.log(`RETRY ${feature} / ネットワークのインターフェースが変わった間に外れたので、この機能を最初からやり直す（変化${interfaceChanges}回）`);
        retried.push({ feature, interfaceChanges, failedSteps });
        continue;
      }
      checks.push(...run.checks);
      break;
    }
  }

  const reportFile = join(state.evidenceDir, "report.json");
  const earlier = existsSync(reportFile) ? (JSON.parse(readFileSync(reportFile, "utf8")) as { checks: Check[] }).checks : [];
  const merged = [...earlier.filter((check) => !features.includes(check.feature)), ...checks];
  const earlierRetried = existsSync(reportFile) ? ((JSON.parse(readFileSync(reportFile, "utf8")) as { retried?: typeof retried }).retried ?? []) : [];
  writeFileSync(
    reportFile,
    JSON.stringify({ url: state.url, startedAt: state.startedAt, writtenAt: new Date().toISOString(), retried: [...earlierRetried, ...retried], checks: merged }, null, 2),
  );
  const failed = checks.filter((check) => !check.ok);
  console.log(`drive: ${checks.length - failed.length}/${checks.length} が通った。証拠 ${state.evidenceDir}`);
  return failed.length === 0;
}
