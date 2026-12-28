import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Entry } from "../src/server/transcript.ts";

export const SESSION = crypto.randomUUID() as string;

// 2.1.358 が書く行を、読む側が使う項目だけにした作り物。
export class Book {
  readonly entries: Entry[] = [];
  #ms: number;

  constructor(start = "2026-12-01T00:00:00.000Z", private readonly entrypoint = "sdk-ts") {
    this.#ms = Date.parse(start);
  }

  add(entry: Partial<Entry> & { type: string }, seconds = 1): this {
    this.#ms += seconds * 1000;
    this.entries.push({ uuid: crypto.randomUUID(), timestamp: new Date(this.#ms).toISOString(), isSidechain: false, entrypoint: this.entrypoint, sessionId: SESSION, ...entry });
    return this;
  }

  user(content: unknown, extra: Record<string, unknown> = {}): this {
    return this.add({ type: "user", message: { role: "user", content }, ...extra });
  }

  assistant(block: Record<string, unknown>, stop_reason = "end_turn", extra: Record<string, unknown> = {}): this {
    return this.add({ type: "assistant", message: { id: `msg_${this.entries.length}`, role: "assistant", model: "claude-test", stop_reason, content: [block] }, ...extra });
  }

  say(text: string, stop_reason = "end_turn"): this {
    return this.assistant({ type: "text", text }, stop_reason);
  }

  call(id: string, name: string, input: unknown): this {
    return this.assistant({ type: "tool_use", id, name, input }, "tool_use");
  }

  result(id: string, text: string): this {
    return this.user([{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }]);
  }

  queued(prompt: string, extra: Record<string, unknown> = {}): this {
    return this.add({ type: "attachment", attachment: { type: "queued_command", prompt, commandMode: "prompt", source_uuid: crypto.randomUUID(), ...extra } });
  }
}

export const jsonl = (entries: Entry[]) => entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");

export type Shelf = { config: string; space: string; folder: string; file: string; write: (entries: Entry[]) => void };

// Claude Code の置き場を一時ディレクトリに作る。
export function shelf(sessionId = SESSION): Shelf {
  const base = mkdtempSync(join(tmpdir(), "cos-transcript-"));
  const space = "/work/cos-test/space";
  const folder = join(base, "projects", space.replaceAll("/", "-"));
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `${sessionId}.jsonl`);
  return { config: base, space, folder, file, write: (entries) => writeFileSync(file, jsonl(entries)) };
}
