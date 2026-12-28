import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { EventLogs } from "../src/server/events.ts";
import type { EventBody } from "../src/shared/protocol.ts";

const home = mkdtempSync(join(tmpdir(), "cos-conversations-"));
afterEach(() => rmSync(home, { recursive: true, force: true }));

const started = (jobId: string): EventBody => ({ kind: "job_started", jobId, botId: "researcher", description: jobId, prompt: "依頼" });

function put(id: string, day: string, bodies: EventBody[]): void {
  const at = `2026-12-${day}T00:00:00.000Z`;
  const dir = join(home, "conversations");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.jsonl`), bodies.map((body, index) => JSON.stringify({ ...body, seq: index + 1, at })).join("\n"));
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, title: id, createdAt: at, updatedAt: at }));
}

test("前のサーバーの仕事は、終わりの記録が無ければ止まったものとして見せる", () => {
  put("c-live", "27", [{ kind: "user", text: "前" }, started("cut")]);
  put("c-old", "26", [
    { kind: "user", text: "昔" },
    started("same"),
    { kind: "job_finished", jobId: "same", botId: "researcher", status: "done", reply: "済み" },
  ]);
  const manager = new ConversationManager({ home } as Config, new EventLogs());
  expect(manager.jobs().map((job) => [job.conversationId, job.jobId, job.status])).toEqual([
    ["c-live", "cut", "aborted"],
    ["c-old", "same", "done"],
  ]);
});
