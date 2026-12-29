import type { Estimate } from "../../shared/protocol.ts";
import { ADD_BOT_TOOL, LIST_BOTS_TOOL, START_BOT_TOOL, STOP_BOT_TOOL, TELL_BOT_TOOL } from "../../shared/protocol.ts";
import type { JobStatus } from "../model/jobs.ts";

const dateTime = new Intl.DateTimeFormat("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const timeOnly = new Intl.DateTimeFormat("ja-JP", { hour: "2-digit", minute: "2-digit" });
const fullDate = new Intl.DateTimeFormat("ja-JP", { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const exact = new Intl.DateTimeFormat("ja-JP", { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export function formatWhen(iso: string | number | Date, now: Date = new Date()): string {
  const date = new Date(iso);
  return sameDay(date, now) ? timeOnly.format(date) : dateTime.format(date);
}

export type ReplyTime = { iso: string; label: string; exact: string };

export function replyTime(iso: string | undefined, now: Date = new Date()): ReplyTime | undefined {
  const date = new Date(iso ?? "");
  if (Number.isNaN(date.getTime())) return undefined;
  const format = sameDay(date, now) ? timeOnly : date.getFullYear() === now.getFullYear() ? dateTime : fullDate;
  return { iso: date.toISOString(), label: format.format(date), exact: exact.format(date) };
}

export function formatDateTime(iso: string | number | Date): string {
  return dateTime.format(new Date(iso));
}

// ターミナルで続けた分の profile は、記録には "端末" で入っている（server/replay.ts の TERMINAL）。画面に出すときだけ替える。
export function profileLabel(profile: string | undefined): string | undefined {
  return profile === "端末" ? "ターミナル" : profile;
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}分${String(seconds % 60).padStart(2, "0")}秒`;
  return `${Math.floor(minutes / 60)}時間${String(minutes % 60).padStart(2, "0")}分`;
}

// 見込みは幅のある値なので、1分以上は分に丸める。
function roughly(ms: number): string {
  if (ms < 59_500) return `${Math.max(1, Math.round(ms / 1000))}秒`;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}分`;
  return `${Math.floor(minutes / 60)}時間${String(minutes % 60).padStart(2, "0")}分`;
}

export function formatEstimate({ count, medianMs, p90Ms }: Estimate): string {
  if (medianMs === undefined || p90Ms === undefined) return `実績不足（過去${count}件）`;
  return `見込み ${roughly(medianMs)} / 9割は${roughly(p90Ms)}以内（過去${count}件）`;
}

export function formatRemaining(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `あと${minutes}分`;
  return `あと${Math.floor(minutes / 60)}時間${minutes % 60}分`;
}

export const STATUS_LABEL: Record<JobStatus | "idle", string> = {
  idle: "未実行",
  running: "実行中",
  done: "完了",
  error: "失敗",
  usage_limit: "利用上限",
  timeout: "時間切れ",
  max_turns: "ターン数の上限",
  aborted: "中断",
};

const TOOL_LABEL: Record<string, string> = {
  WebSearch: "Web検索",
  WebFetch: "ページの読み込み",
  Bash: "コマンドの実行",
  Read: "ファイルの読み取り",
  Write: "ファイルの作成",
  Edit: "ファイルの編集",
  Glob: "ファイルの検索",
  Grep: "文字列の検索",
  Skill: "スキルの読み込み",
  [START_BOT_TOOL]: "botの開始",
  [LIST_BOTS_TOOL]: "botの確認",
  [TELL_BOT_TOOL]: "botへの追加の指示",
  [STOP_BOT_TOOL]: "botの停止",
  [ADD_BOT_TOOL]: "botの追加",
};

export function toolLabel(name: string): string {
  return TOOL_LABEL[name] ?? name;
}

const INPUT_KEYS = ["command", "query", "url", "file_path", "path", "pattern", "skill", "description", "prompt"];

export function summarizeInput(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input !== "object") return String(input);
  const record = input as Record<string, unknown>;
  for (const key of INPUT_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value !== "") return value.replace(/\s+/g, " ");
  }
  const json = JSON.stringify(input);
  return json === "{}" ? "" : json;
}

export function firstLine(text: string, max = 96): string {
  const line = text.split("\n").find((candidate) => candidate.trim() !== "") ?? "";
  const plain = line.replace(/^[#>\-*\s]+/, "").replace(/\*\*/g, "");
  return plain.length > max ? `${plain.slice(0, max)}…` : plain;
}

export function pretty(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

export function reasonText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}
