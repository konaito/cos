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
import { driveSending } from "../features/sending.ts";
import { driveSite } from "../features/site.ts";
import { NetworkWatch } from "./network.ts";
import { PAGE_DIAGNOSTICS } from "./page.ts";
import { readState, type State } from "./place.ts";
import { die } from "./process.ts";
import { type Check, Run } from "./run.ts";
import { guard } from "./server.ts";

const FEATURE_ATTEMPTS = 2;

// drive all は、この順に流す。前の機能がサーバーに残した状態（利用上限など）を、後ろの機能が前提にしている。
const DRIVERS: Record<string, (run: Run) => Promise<void>> = {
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
  sending: driveSending,
};
export const FEATURES = Object.keys(DRIVERS);

type Retried = { feature: string; interfaceChanges: number; failedSteps: string[] };
type Took = { feature: string; seconds: number; browserCalls: number; browserSeconds: number };
type Report = { url: string; startedAt: string; writtenAt: string; retried?: Retried[]; took?: Took[]; checks: Check[] };

const seconds = (ms: number) => Math.round(ms / 100) / 10;

async function driveOnce(run: Run): Promise<void> {
  try {
    run.browser.viewport(1440, 900);
    await DRIVERS[run.feature]!(run);
  } catch (error) {
    run.check("最後まで通す", false, String(error));
    try {
      run.browser.screenshot("99-failed");
      run.check("外れたときのページの通信（診断）", false, JSON.stringify(run.browser.eval(PAGE_DIAGNOSTICS)));
    } catch {
      console.log(`失敗した画面を撮れなかった（${run.feature}）`);
    }
  }
}

async function driveFeature(state: State, feature: string, retried: Retried[], took: Took[]): Promise<Check[]> {
  const began = performance.now();
  const time: Took = { feature, seconds: 0, browserCalls: 0, browserSeconds: 0 };
  took.push(time);
  for (let attempt = 1; ; attempt++) {
    const watch = new NetworkWatch();
    const run = new Run(state, feature);
    await driveOnce(run);
    const interfaceChanges = watch.stop();
    time.seconds = seconds(performance.now() - began);
    time.browserCalls += run.browser.calls;
    time.browserSeconds = seconds(time.browserSeconds * 1000 + run.browser.callMs);
    const failedSteps = run.checks.filter((check) => !check.ok).map((check) => check.step);
    const networkMoved = interfaceChanges > 0 || run.browser.networkErrors > 0;
    if (failedSteps.length === 0 || !networkMoved || attempt >= FEATURE_ATTEMPTS) {
      console.log(`TIME ${feature} / ${time.seconds}秒（agent-browser ${time.browserCalls}回で${time.browserSeconds}秒）`);
      return run.checks;
    }
    console.log(`RETRY ${feature} / ネットワークのインターフェースが変わった間に外れたので、この機能を最初からやり直す（変化${interfaceChanges}回）`);
    retried.push({ feature, interfaceChanges, failedSteps });
  }
}

// 同じ launch で前に流した、ほかの機能の結果は残す。
function writeReport(state: State, features: string[], checks: Check[], retried: Retried[], took: Took[]): void {
  const file = join(state.evidenceDir, "report.json");
  const earlier: Partial<Report> = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Report) : {};
  const report: Report = {
    url: state.url,
    startedAt: state.startedAt,
    writtenAt: new Date().toISOString(),
    retried: [...(earlier.retried ?? []), ...retried],
    took: [...(earlier.took ?? []).filter(({ feature }) => !features.includes(feature)), ...took],
    checks: [...(earlier.checks ?? []).filter((check) => !features.includes(check.feature)), ...checks],
  };
  writeFileSync(file, JSON.stringify(report, null, 2));
}

export async function drive(names: string[]): Promise<boolean> {
  const state = readState();
  guard(state);
  const features = names.length === 0 || names.includes("all") ? FEATURES : names;
  const unknown = features.filter((name) => !FEATURES.includes(name));
  if (unknown.length > 0) die(`知らない機能: ${unknown.join(", ")}（使えるのは ${FEATURES.join(", ")}, all）`);

  const checks: Check[] = [];
  const retried: Retried[] = [];
  const took: Took[] = [];
  for (const feature of features) checks.push(...(await driveFeature(state, feature, retried, took)));

  writeReport(state, features, checks, retried, took);
  const failed = checks.filter((check) => !check.ok);
  console.log(`drive: ${checks.length - failed.length}/${checks.length} が通った。証拠 ${state.evidenceDir}`);
  return failed.length === 0;
}
