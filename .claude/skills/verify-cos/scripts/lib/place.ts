import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { testClients } from "../../../../../src/server/commandcaller.ts";
import { die, sh } from "./process.ts";

export const SCRIPTS = dirname(import.meta.dir);
export const REPO = resolve(SCRIPTS, "../../../..");
export const FIXTURES = join(REPO, "test", "fixtures");
export const RUN_DIR_SPEC = process.env.COS_VERIFY_RUN || join("/tmp", "cos-verify", createHash("sha1").update(REPO).digest("hex").slice(0, 8));
export const RUN_DIR = resolve(RUN_DIR_SPEC);
export const STATE_FILE = join(RUN_DIR, "state.json");
export const PROFILE = "fake";
export const GH_ANSWER = join(RUN_DIR, "gh-answer");
// 偽の claude が会話の記録を置き、サーバーが読む場所。本物の ~/.claude は使わない。
export const CLAUDE_DIR = join(RUN_DIR, "claude");

// macOS の /tmp は /private/tmp を指すので、まだ無い置き場は、在る親から実際の場所を出す。
function realTarget(path: string): string {
  const at = resolve(path);
  return existsSync(at) ? realpathSync(at) : join(realTarget(dirname(at)), basename(at));
}

// /tmp と /var は macOS が / の直下に置くリンク。それより下のリンクは、rm と mkdir の行き先を判定した場所からずらす。
function throughLink(at: string): boolean {
  if (dirname(at) === at || dirname(dirname(at)) === dirname(at)) return false;
  return lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink() === true || throughLink(dirname(at));
}

// resolve() は .. を文字の上で畳むが、OS はリンクを辿ってから解くので、.. の入った指定は受けない。
export function runDirRefusal(runDir: string): string | undefined {
  const at = resolve(runDir);
  if (!runDir.split("/").includes("..") && !throughLink(at) && testClients(realTarget(at), "probe") !== undefined) return undefined;
  return `検証の置き場 ${runDir} は使えないので、起動しない。/tmp か $TMPDIR の下で、.. もリンクも通らないパスだけを使える。外では、サーバーが検証用のブラウザからの操作を 403 で断る。COS_VERIFY_RUN を外すか、条件に合うパスを指す`;
}

export function requireTempRunDir(runDir: string): void {
  const refusal = runDirRefusal(runDir);
  if (refusal !== undefined) die(refusal);
}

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
