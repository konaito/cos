import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { die, sh } from "./process.ts";

export const SCRIPTS = dirname(import.meta.dir);
export const REPO = resolve(SCRIPTS, "../../../..");
export const FIXTURES = join(REPO, "test", "fixtures");
export const RUN_DIR = process.env.COS_VERIFY_RUN ?? join("/tmp", "cos-verify", createHash("sha1").update(REPO).digest("hex").slice(0, 8));
export const STATE_FILE = join(RUN_DIR, "state.json");
export const PROFILE = "fake";
export const GH_ANSWER = join(RUN_DIR, "gh-answer");
// 偽の claude が会話の記録を置き、サーバーが読む場所。本物の ~/.claude は使わない。
export const CLAUDE_DIR = join(RUN_DIR, "claude");

export const PUBLIC_HOST = "cos-api.verify";

export type State = {
  pid: number;
  port: number;
  url: string;
  runDir: string;
  home: string;
  camHome: string;
  launcher: string;
  agentsRoot: string;
  session: string;
  evidenceDir: string;
  startedAt: string;
  copiedRecords: number;
  sitePid: number;
  siteUrl: string;
};

export function mainCheckout(): string {
  const common = sh(["git", "-C", REPO, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (common.code !== 0 || common.stdout === "") die(`git の共通ディレクトリが分からない: ${common.stderr}`);
  return dirname(common.stdout);
}

export const evidenceRoot = () => process.env.COS_VERIFY_EVIDENCE ?? join(mainCheckout(), "artifacts", "verify");

export function readState(): State {
  if (!existsSync(STATE_FILE)) die(`起動していない（${STATE_FILE} が無い）。先に launch を流す`);
  return JSON.parse(readFileSync(STATE_FILE, "utf8")) as State;
}

export function saveState(state: State): void {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}
