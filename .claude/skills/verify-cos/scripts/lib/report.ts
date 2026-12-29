import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { State } from "./place.ts";
import type { Check } from "./run.ts";

export type Retried = { feature: string; interfaceChanges: number; failedSteps: string[] };
export type Took = { feature: string; seconds: number; browserCalls: number; browserSeconds: number };
type Report = { url: string; startedAt: string; writtenAt: string; retried?: Retried[]; took?: Took[]; checks: Check[] };

const reportIn = (dir: string) => join(dir, "report.json");
const readReport = (dir: string) => JSON.parse(readFileSync(reportIn(dir), "utf8")) as Report;
const save = (dir: string, report: Report) => writeFileSync(reportIn(dir), JSON.stringify(report, null, 2));

// 同じ launch で前に流した、ほかの機能の結果は残す。
export function writeReport(state: State, features: string[], checks: Check[], retried: Retried[], took: Took[]): void {
  const earlier: Partial<Report> = existsSync(reportIn(state.evidenceDir)) ? readReport(state.evidenceDir) : {};
  save(state.evidenceDir, {
    url: state.url,
    startedAt: state.startedAt,
    writtenAt: new Date().toISOString(),
    retried: [...(earlier.retried ?? []), ...retried],
    took: [...(earlier.took ?? []).filter(({ feature }) => !features.includes(feature)), ...took],
    checks: [...(earlier.checks ?? []).filter((check) => !features.includes(check.feature)), ...checks],
  });
}

// run は機能ごとに別のサーバーで流すので、機能ごとの報告を1つにまとめる。
export function mergeReports(evidenceDir: string, features: string[]): { checks: number; failed: number; missing: string[] } {
  const found = features.filter((feature) => existsSync(reportIn(join(evidenceDir, feature))));
  const reports = found.map((feature) => readReport(join(evidenceDir, feature)));
  const checks = reports.flatMap((report) => report.checks);
  save(evidenceDir, {
    url: "",
    startedAt: reports.map((report) => report.startedAt).sort()[0] ?? "",
    writtenAt: new Date().toISOString(),
    retried: reports.flatMap((report) => report.retried ?? []),
    took: reports.flatMap((report) => report.took ?? []),
    checks,
  });
  return { checks: checks.length, failed: checks.filter((check) => !check.ok).length, missing: features.filter((feature) => !found.includes(feature)) };
}
