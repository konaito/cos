#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const FIXTURES = join(import.meta.dir, "../../../../test/fixtures");
const speed = Number(process.env.FAKE_CLAUDE_SPEED ?? "1");
const logPath = process.env.FAKE_CLAUDE_LOG;
const SESSION = "00000000-0000-4000-8000-00000000fa4e";

type Message = Record<string, unknown>;

function log(line: string): void {
  if (logPath) appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`);
}

function out(message: Message): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function replay(name: string, patch: (message: Message) => Message = (message) => message): Promise<void> {
  let previous = 0;
  for (const line of readFileSync(join(FIXTURES, name), "utf8").trim().split("\n")) {
    const { t, ...message } = JSON.parse(line) as Message & { t: number };
    await sleep(Math.max(0, t - previous) / speed);
    previous = t;
    out(patch(message));
  }
}

function resetsLater(message: Message): Message {
  if (message.type !== "rate_limit_event") return message;
  const resetsAt = Math.floor(Date.now() / 1000) + 37 * 60;
  return { ...message, rate_limit_info: { ...(message.rate_limit_info as Message), resetsAt } };
}

const init: Message = {
  type: "system",
  subtype: "init",
  cwd: process.cwd(),
  session_id: SESSION,
  tools: ["Task"],
  mcp_servers: [],
  model: "fake-claude",
  permissionMode: "bypassPermissions",
  apiKeySource: "none",
  claude_code_version: "2.1.358",
  agents: ["cos", "researcher", "skill-publisher"],
  uuid: crypto.randomUUID(),
};

function delta(text: string): Message {
  return {
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    parent_tool_use_id: null,
    session_id: SESSION,
    uuid: crypto.randomUUID(),
  };
}

function assistantText(text: string): Message {
  return {
    type: "assistant",
    message: {
      id: `msg_fake_${Date.now()}`,
      type: "message",
      role: "assistant",
      model: "fake-claude",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      usage: { input_tokens: 0, output_tokens: 0 },
    },
    parent_tool_use_id: null,
    session_id: SESSION,
    uuid: crypto.randomUUID(),
  };
}

function success(text: string): Message {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 0,
    duration_api_ms: 0,
    num_turns: 1,
    result: text,
    stop_reason: "end_turn",
    session_id: SESSION,
    total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
    modelUsage: {},
    permission_denials: [],
    uuid: crypto.randomUUID(),
  };
}

async function streamed(text: string, chunk: number, pauseMs: number): Promise<void> {
  out(init);
  await sleep(200 / speed);
  for (let i = 0; i < text.length; i += chunk) {
    out(delta(text.slice(i, i + chunk)));
    await sleep(pauseMs / speed);
  }
  out(assistantText(text));
  out(success(text));
}

function userResult(toolUseId: string, text: string): Message {
  return {
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: [{ type: "text", text }] }] },
    parent_tool_use_id: null,
    session_id: SESSION,
    uuid: crypto.randomUUID(),
  };
}

const CROWD = 12;

async function crowd(): Promise<void> {
  const ids = Array.from({ length: CROWD }, (_, i) => `toolu_crowd_${i + 1}`);
  out(init);
  await sleep(3000 / speed);
  for (const [i, id] of ids.entries()) {
    const message = assistantText("");
    const input = { description: `${i + 1}件目`, subagent_type: "char-counter", prompt: "文字数を数える" };
    out({ ...message, message: { ...(message.message as Message), content: [{ type: "tool_use", id, name: "Agent", input }], stop_reason: null } });
    await sleep((i < 2 ? 3000 : 300) / speed);
  }
  await sleep(25_000 / speed);
  for (const [i, id] of ids.entries()) {
    out(userResult(id, "7文字"));
    await sleep((i >= CROWD - 3 ? 3000 : 300) / speed);
  }
  out(assistantText("全部終わった。"));
  out(success("全部終わった。"));
}

const PLAIN = "どういたしまして。また何かあれば言って。\n\n- これは検証用の偽の返事\n- 文は少しずつ流れる";
const SLOW = "ゆっくり書いている。".repeat(60);

async function respond(prompt: string): Promise<void> {
  log(`prompt ${JSON.stringify(prompt)}`);
  if (prompt.includes("上限")) return replay("sdk-usage-limit.jsonl", resetsLater);
  if (prompt.includes("マネージャー")) return replay("sdk-nested.jsonl");
  if (prompt.includes("同時")) return replay("sdk-two-bots.jsonl");
  if (prompt.includes("止められる")) return replay("sdk-agent-denied.jsonl");
  if (prompt.includes("大勢")) return crowd();
  if (prompt.includes("ゆっくり")) return streamed(SLOW, 4, 250);
  return streamed(PLAIN, 3, 70);
}

function promptOf(message: Message): string {
  const content = (message.message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block: { type?: string; text?: string }) => (block.type === "text" ? (block.text ?? "") : "")).join("");
}

log(`argv ${JSON.stringify(process.argv.slice(2))}`);

let buffer = "";
let answered = false;
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf("\n");
    if (line === "") continue;
    const message = JSON.parse(line) as Message;
    log(`stdin ${line.slice(0, 400)}`);
    if (message.type === "control_request") {
      out({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { hook_on_failure_supported: true } } });
    } else if (message.type === "user" && !answered) {
      answered = true;
      respond(promptOf(message)).then(
        () => process.exit(0),
        (error: unknown) => {
          log(`error ${String(error)}`);
          process.exit(1);
        },
      );
    }
  }
}
