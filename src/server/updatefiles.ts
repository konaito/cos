// サーバーと更新役（scripts/update/）が、ファイルでやり取りする場所と形。HTTP は認証が無いので、指示には使わない。
// 更新役は node_modules の入れ替え中も動くので、ここは外の部品を読み込まない。
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const updateDir = (home: string) => join(home, "update");
export const controlFile = (home: string) => join(updateDir(home), "control.json");
export const serverFile = (home: string, port: number) => join(updateDir(home), `server-${port}.json`);
export const statusFile = (home: string) => join(updateDir(home), "status.json");
export const approvalFile = (home: string) => join(updateDir(home), "approval.json");

// 更新役の指示。until を過ぎたら無いのと同じにする。更新役が消えても、後回しが解ける。
// when_idle は手が空いたら開始を止める。drain はすぐ開始を止め、動いている分には触らない。
// pause はすぐ開始を止め、動いている分も続きから動かせる形で止める。pause を知らない版のサーバーは、when_idle として扱う。
export type Control = { id: string; mode: "when_idle" | "drain" | "pause"; until: number };
// closed は、新しい仕事を始めない状態で、動いている仕事も無い。
export type ServerStatus = { pid: number; version?: string; closed: boolean; controlId?: string; updatedAt: number };

export function readJson<T>(path: string): T | undefined {
  try {
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : undefined;
  } catch {
    return undefined;
  }
}

// 途中で落ちても、前の中身か新しい中身のどちらかが残る。
export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const draft = `${path}.${process.pid}.tmp`;
  writeFileSync(draft, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(draft, path);
}

export const removeFile = (path: string) => rmSync(path, { force: true });
