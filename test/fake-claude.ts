// 本物のサーバーを通す試験で使う、偽の Claude Code。記録を残し、同じセッションの続きから仕事を進める。
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Message = Record<string, unknown>;
type Answer = { continue?: boolean; hookSpecificOutput?: { permissionDecision?: string } };

const args = process.argv.slice(2);
const argOf = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1));
const AGENT = argOf("--agent") ?? "cos";
const SESSION = argOf("--resume") ?? crypto.randomUUID();
// 試験と、続きのセッションが読む置き場。
const PLACE = process.env.FAKE_CLAUDE_DIR!;
const project = join(process.env.CLAUDE_CONFIG_DIR!, "projects", process.cwd().replaceAll(/[^a-zA-Z0-9]/g, "-"));
mkdirSync(project, { recursive: true });

const out = (message: Message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const framed = (body: Message): Message => ({ parent_tool_use_id: null, session_id: SESSION, uuid: crypto.randomUUID(), ...body });
const record = (type: string, message: Message) =>
  appendFileSync(join(project, `${SESSION}.jsonl`), `${JSON.stringify({ type, message, uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), isSidechain: false, entrypoint: "sdk-ts", sessionId: SESSION, cwd: process.cwd() })}\n`);
const note = (file: string, line: string) => appendFileSync(join(PLACE, file), `${line}\n`);

const replies = new Map<string, (response: Message) => void>();
let hooks: Record<string, { matcher?: string; hookCallbackIds: string[] }[]> = {};

function control(request: Message): Promise<Message> {
  const id = crypto.randomUUID();
  const { promise, resolve } = Promise.withResolvers<Message>();
  replies.set(id, resolve);
  out({ type: "control_request", request_id: id, request });
  return promise;
}

async function ask(event: string, name: string, input: Message, id: string): Promise<Answer[]> {
  const matching = (hooks[event] ?? []).filter(({ matcher }) => matcher === undefined || new RegExp(`^(?:${matcher})$`).test(name));
  const asked = matching.flatMap(({ hookCallbackIds }) => hookCallbackIds).map((callbackId) =>
    control({ subtype: "hook_callback", callback_id: callbackId, tool_use_id: id, input: { hook_event_name: event, session_id: SESSION, transcript_path: "", cwd: process.cwd(), tool_name: name, tool_input: input, tool_use_id: id, agent_type: AGENT } }),
  );
  return (await Promise.all(asked)) as Answer[];
}

function say(content: Message[], stopReason: string): void {
  const message = { id: crypto.randomUUID(), type: "message", role: "assistant", model: "fake", content, stop_reason: stopReason, usage: { input_tokens: 0, output_tokens: 0 } };
  record("assistant", message);
  out(framed({ type: "assistant", message }));
}

const result = (text: string, reason: string) =>
  out(framed({ type: "result", subtype: "success", is_error: false, duration_ms: 0, duration_api_ms: 0, num_turns: 1, result: text, stop_reason: "end_turn", terminal_reason: reason, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, permission_denials: [] }));

class Stopped extends Error {}

// 道具を1回使う。本物と同じく、hook が continue: false を返すと、道具の結果を残してから番を終える。
async function use(name: string, input: Message, run: () => Promise<string>): Promise<string> {
  const id = `toolu_${crypto.randomUUID()}`;
  say([{ type: "tool_use", id, name, input }], "tool_use");
  const before = await ask("PreToolUse", name, input, id);
  const denied = before.some((answer) => answer.hookSpecificOutput?.permissionDecision === "deny");
  const text = denied ? "止められた" : await run();
  const after = denied ? [] : await ask("PostToolUse", name, input, id);
  const message = { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: denied }] };
  record("user", message);
  out(framed({ type: "user", message }));
  if ([...before, ...after].some((answer) => answer.continue === false)) throw new Stopped();
  return text;
}

let rpc = 0;
async function mcp(method: string, params: Message): Promise<Message> {
  const response = await control({ subtype: "mcp_message", server_name: "cos", message: { jsonrpc: "2.0", id: ++rpc, method, params } });
  return (response.mcp_response as { result: Message }).result;
}

async function startBot(input: Message): Promise<string> {
  await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } });
  await control({ subtype: "mcp_message", server_name: "cos", message: { jsonrpc: "2.0", method: "notifications/initialized" } });
  return JSON.stringify(await mcp("tools/call", { name: "start_bot", arguments: input }));
}

// 1歩ごとに道具を使う bot。finish のファイルができるまで終わらない。
async function work(): Promise<string> {
  const steps = join(PLACE, `${SESSION}.steps`);
  const done = () => (existsSync(steps) ? readFileSync(steps, "utf8").trim().split("\n").length : 0);
  while (!existsSync(join(PLACE, "finish"))) {
    await use("Bash", { command: "echo step" }, async () => {
      await Bun.sleep(200);
      note(`${SESSION}.steps`, String(process.pid));
      return `step ${done()}`;
    });
  }
  return `終わり ${done()}歩`;
}

async function reply(text: string): Promise<string> {
  note("prompts", JSON.stringify({ agent: AGENT, session: SESSION, text, pid: process.pid }));
  if (AGENT !== "cos") return work();
  if (text === "頼む") {
    await use("mcp__cos__start_bot", {}, () => startBot({ bot: "progress", title: "調べ", prompt: "調べて" }));
    return "任せた";
  }
  if (text === "返事をしない") await new Promise(() => {});
  if (text.endsWith("添付を読んで")) {
    const file_path = /^- .*: (\/.*)$/m.exec(text)![1]!;
    return `読んだ: ${await use("Read", { file_path }, async () => readFileSync(file_path, "utf8"))}`;
  }
  return `答え: ${text}`;
}

let introduced = false;
async function turn({ uuid, message }: { uuid: string; message: { content: { text: string }[] } }): Promise<void> {
  record("user", { role: "user", content: message.content });
  if (!introduced) out(framed({ type: "system", subtype: "init", cwd: process.cwd(), tools: [], mcp_servers: [], model: "fake", permissionMode: "bypassPermissions", apiKeySource: "none", agents: [AGENT], user_message_uuids: [uuid] }));
  introduced = true;
  try {
    const text = await reply(message.content.map((block) => block.text).join("\n"));
    say([{ type: "text", text }], "end_turn");
    result(text, "completed");
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
    result("", "hook_stopped");
  }
}

function receive(input: Message): void {
  if (input.type === "control_response") {
    const response = input.response as { request_id: string; response?: Message };
    replies.get(response.request_id)?.(response.response ?? {});
  } else if (input.type === "control_request") {
    const request = input.request as { subtype: string; hooks?: typeof hooks };
    if (request.subtype === "initialize") hooks = request.hooks ?? {};
    out({ type: "control_response", response: { subtype: "success", request_id: input.request_id, response: { hook_on_failure_supported: true, settings_applied: true, models: [] } } });
  } else if (input.type === "user") void turn(input as never);
}

let buffer = "";
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  const lines = buffer.split("\n");
  buffer = lines.pop()!;
  for (const line of lines) if (line.trim() !== "") receive(JSON.parse(line) as Message);
}
process.exit(0);
