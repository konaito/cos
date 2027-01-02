import { driveAck } from "../features/ack.ts";
import { driveAttention } from "../features/attention.ts";
import { driveBots } from "../features/bots.ts";
import { driveChat } from "../features/chat.ts";
import { driveCommands } from "../features/commands.ts";
import { driveConnection } from "../features/connection.ts";
import { driveDelegation } from "../features/delegation.ts";
import { driveLauncher } from "../features/launcher.ts";
import { driveLimits } from "../features/limits.ts";
import { driveOpen } from "../features/open.ts";
import { drivePipeline } from "../features/pipeline.ts";
import { driveRecords } from "../features/records.ts";
import { driveRetry } from "../features/retry.ts";
import { driveRunning } from "../features/running.ts";
import { driveScreen } from "../features/screen.ts";
import { driveScroll } from "../features/scroll.ts";
import { driveSearch } from "../features/search.ts";
import { driveSending } from "../features/sending.ts";
import { driveSettings } from "../features/settings.ts";
import { driveShortcuts } from "../features/shortcuts.ts";
import { browserUse } from "./browser.ts";
import { NetworkWatch } from "./network.ts";
import { PAGE_DIAGNOSTICS } from "./page.ts";
import { readState, type State } from "./place.ts";
import { die } from "./process.ts";
import { type Retried, type Took, writeReport } from "./report.ts";
import { type Check, Run } from "./run.ts";
import { guard } from "./server.ts";

const FEATURE_ATTEMPTS = 2;

// drive に何を渡しても、この順に流す。
const DRIVERS: Record<string, (run: Run) => Promise<void>> = {
  chat: driveChat,
  delegation: driveDelegation,
  commands: driveCommands,
  limits: driveLimits,
  bots: driveBots,
  running: driveRunning,
  pipeline: drivePipeline,
  records: driveRecords,
  retry: driveRetry,
  open: driveOpen,
  "scroll-wide": (run) => driveScroll(run, 1440, 900),
  "scroll-narrow": (run) => driveScroll(run, 390, 844),
  connection: driveConnection,
  attention: driveAttention,
  sending: driveSending,
  ack: driveAck,
  search: driveSearch,
  launcher: driveLauncher,
  shortcuts: driveShortcuts,
  settings: driveSettings,
  screen: driveScreen,
};
export const FEATURES = Object.keys(DRIVERS);
const GROUPS: Record<string, string[]> = { scroll: ["scroll-wide", "scroll-narrow"] };
// 並べて流すとき、長くかかる機能を後に残すと全体が延びるので、先に始める。
const LONG = ["attention", "scroll-wide", "scroll-narrow", "delegation", "pipeline", "running", "sending"];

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
  const used = { ...browserUse };
  const time: Took = { feature, seconds: 0, browserCalls: 0, browserSeconds: 0 };
  took.push(time);
  for (let attempt = 1; ; attempt++) {
    const watch = new NetworkWatch();
    const run = new Run(state, feature);
    await driveOnce(run);
    const interfaceChanges = watch.stop();
    time.seconds = seconds(performance.now() - began);
    time.browserCalls = browserUse.calls - used.calls;
    time.browserSeconds = seconds(browserUse.ms - used.ms);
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

export function checkFeatures(names: string[]): string[] {
  if (names.length === 0) die(`流す機能の名前を渡す（使えるのは ${FEATURES.join(", ")}）`);
  const wanted = names.flatMap((name) => (name === "all" ? FEATURES : (GROUPS[name] ?? [name])));
  const unknown = wanted.filter((name) => !FEATURES.includes(name));
  if (unknown.length > 0) die(`知らない機能: ${unknown.join(", ")}（使えるのは ${[...Object.keys(GROUPS), ...FEATURES].join(", ")}, all）`);
  if (!names.includes("all") && FEATURES.every((name) => wanted.includes(name))) die("全部の機能を並べて渡さない。変更に関係する機能だけを渡す。全部を流す必要があるなら all を渡す");
  return FEATURES.filter((name) => wanted.includes(name));
}

export const longestFirst = (features: string[]) => features.toSorted((a, b) => rank(a) - rank(b));
const rank = (feature: string) => (LONG.includes(feature) ? LONG.indexOf(feature) : LONG.length);

export async function drive(names: string[]): Promise<boolean> {
  const features = checkFeatures(names);
  const state = readState();
  guard(state);

  const checks: Check[] = [];
  const retried: Retried[] = [];
  const took: Took[] = [];
  for (const feature of features) checks.push(...(await driveFeature(state, feature, retried, took)));

  writeReport(state, features, checks, retried, took);
  const failed = checks.filter((check) => !check.ok);
  console.log(`drive: ${checks.length - failed.length}/${checks.length} が通った。証拠 ${state.evidenceDir}`);
  return failed.length === 0;
}
