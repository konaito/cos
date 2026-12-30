import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { Database } from "bun:sqlite";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import { looseCommands } from "./commands.ts";
import { denyFinal } from "./hooks.ts";
import { findPath, isKept, mentionsPath, searchReaches } from "./paths.ts";

// repo#番号 → 合格した head。後に控えたものほど後ろに並ぶ。
type Heads = Map<string, string>;

const MAX_APPROVALS = 200;
const LOCK_WAIT_MS = 2000;
const KEY = /^[0-9a-f]{64}$/;
const Entries = z.array(z.tuple([z.string().regex(/^[\w.-]+\/[\w.-]+#\d+$/), z.string().regex(/^[0-9a-f]{40}$/)]));

export const approvalsDir = (home: string) => join(home, "approvals");

type Row = { body: string; mac: string };

// 控えの全体に1つの署名を付ける。1件ずつ署名すると、取り消した合格の古い行だけを戻せる。
export class SealedHeads {
  readonly #db: string;
  readonly #key: string;
  #distrusted = false;
  problem?: string;

  constructor(private readonly dir: string) {
    this.#db = join(dir, "heads.sqlite");
    this.#key = join(dir, "key");
  }

  read(): Heads {
    if (this.#distrusted || !existsSync(this.#db)) return new Map();
    try {
      const heads = this.#open((db) => this.#verified(db));
      this.problem = undefined;
      return heads;
    } catch (error) {
      this.#report("合格の記録を読み込めません", error);
      return new Map();
    }
  }

  // 書けなかったときは、前の控えごと捨てる。取り消しだけが書けずに、前の合格が残ることを避ける。
  update(change: (heads: Heads) => void): void {
    try {
      this.#write(change);
    } catch (first) {
      this.#report("合格の記録に書き込めないので、記録を破棄します", first);
      try {
        this.#discard();
        this.#write(change);
      } catch (second) {
        this.#report("合格の記録を作り直せません", second);
        return;
      }
    }
    this.#distrusted = false;
    this.problem = undefined;
  }

  #write(change: (heads: Heads) => void): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    this.#open((db) =>
      db
        .transaction(() => {
          db.run("CREATE TABLE IF NOT EXISTS sealed (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL, mac TEXT NOT NULL)");
          const heads: Heads = this.#distrusted ? new Map() : this.#verified(db);
          change(heads);
          const body = JSON.stringify([...heads].slice(-MAX_APPROVALS));
          const mac = this.#seal(this.#readKey() ?? this.#createKey(), body).toString("hex");
          db.run("INSERT OR REPLACE INTO sealed (id, body, mac) VALUES (1, ?, ?)", [body, mac]);
        })
        .immediate(),
    );
  }

  #open<T>(use: (db: Database) => T): T {
    const db = new Database(this.#db, { create: true, strict: true });
    try {
      db.run(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`);
      db.run("PRAGMA fullfsync = 1");
      return use(db);
    } finally {
      db.close();
    }
  }

  #verified(db: Database): Heads {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sealed'").get()) return new Map();
    const row = db.query<Row, []>("SELECT body, mac FROM sealed WHERE id = 1").get();
    if (!row) return new Map();
    const key = this.#readKey();
    const given = Buffer.from(String(row.mac), "hex");
    const expected = key && this.#seal(key, String(row.body));
    if (!expected || given.length !== expected.length || !timingSafeEqual(given, expected)) {
      console.error("合格の控えの署名が合わないので、どの合格も使わない");
      return new Map();
    }
    return new Map(Entries.parse(JSON.parse(row.body)));
  }

  #seal(key: string, body: string): Buffer {
    return createHmac("sha256", Buffer.from(key, "hex")).update(`cos-approvals-v1\n${body}`).digest();
  }

  #readKey(): string | undefined {
    if (!existsSync(this.#key)) return undefined;
    const key = readFileSync(this.#key, "utf8").trim();
    return KEY.test(key) ? key : undefined;
  }

  #createKey(): string {
    const key = randomBytes(32).toString("hex");
    const draft = `${this.#key}.${process.pid}.tmp`;
    writeFileSync(draft, key, { mode: 0o600 });
    renameSync(draft, this.#key);
    return key;
  }

  #discard(): void {
    this.#distrusted = true;
    // 鍵か控えのどちらかを消せれば、前の合格は立て直した後も署名が合わない。
    const failures = [this.#key, this.#db, `${this.#db}-journal`].flatMap((path) => {
      try {
        rmSync(path, { force: true });
        return [];
      } catch (error) {
        return [error];
      }
    });
    if (existsSync(this.#key) && existsSync(this.#db)) throw failures[0];
  }

  #report(what: string, error: unknown): void {
    this.problem = `${what}（${String(error).slice(0, 160)}）`;
    console.error(this.problem);
  }
}

export class Approvals {
  readonly #sealed: SealedHeads;

  constructor(dir: string) {
    this.#sealed = new SealedHeads(dir);
  }

  static key(repo: string, number: number): string {
    return `${repo.toLowerCase()}#${number}`;
  }

  get problem(): string | undefined {
    return this.#sealed.problem;
  }

  head(repo: string, number: number): string | undefined {
    return this.#sealed.read().get(Approvals.key(repo, number));
  }

  record(report: string): void {
    const verdicts = [...report.matchAll(/^[\s*#`>-]*(?:1\.\s*)?判定[:：][\s*`]*(合格|不合格|判定できない)[\s*`]+([\w.-]+\/[\w.-]+)#(\d+)\s+([0-9a-f]{40})\b/gm)];
    this.#sealed.update((heads) => {
      if (verdicts.length !== 1) {
        // どの PR の判定か読めない報告は、番号が出てくる PR の前の合格も取り消す。
        for (const key of [...heads.keys()]) {
          if (new RegExp(`(#|pull/)${key.split("#")[1]}(?!\\d)`).test(report)) heads.delete(key);
        }
        return;
      }
      const [, verdict, repo, number, head] = verdicts[0]!;
      const key = Approvals.key(repo!, Number(number));
      heads.delete(key);
      if (verdict === "合格") heads.set(key, head!);
    });
  }
}

// 相対パスと ~ も見る。bot の cwd は COS_HOME の中にあり、../approvals で届く。
function pointsInside(command: string, dir: string, cwd: string): boolean {
  if (mentionsPath(command, dir) || findPath(command, cwd, (path) => isKept(dir, path, "/")) !== undefined) return true;
  // findPath は変数を含む語を飛ばすので、../approvals/$F の形をここで見る。
  return looseCommands(command)
    .flat()
    .flatMap((word) => word.split(/[=<>]/))
    .filter((word) => word.toLowerCase().includes(basename(dir)))
    .some((word) => isKept(dir, word.replace(/^(~|\$HOME|\$\{HOME\})(?=\/)/, homedir()), cwd));
}

// サーバーだけが読み書きする控えの置き場を、bot のファイルの道具と Bash から閉じる。
export function denyKeptDir(dir: string, what: string, { fromAbove = false } = {}): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const { command, file_path, notebook_path, path } = input.tool_input as Record<string, unknown>;
    const target = String(file_path ?? notebook_path ?? path ?? "");
    const touches =
      input.tool_name === "Bash" ? pointsInside(String(command ?? ""), dir, input.cwd)
      : input.tool_name === "Grep" || input.tool_name === "Glob" ? searchReaches(dir, input.tool_name, input.tool_input as { path?: unknown; pattern?: unknown }, input.cwd, fromAbove)
      : target !== "" && isKept(dir, target, input.cwd);
    if (!touches) return {};
    return denyFinal(`${dir} は ${what}と署名の鍵の保存先です。読み書きするのはサーバーだけで、bot は触れません`);
  };
}

export const denyApprovalsAccess = (home: string, options?: { fromAbove: boolean }) => denyKeptDir(approvalsDir(home), "verifier の合格の記録", options);
