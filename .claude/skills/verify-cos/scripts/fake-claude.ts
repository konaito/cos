#!/usr/bin/env bun
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const FIXTURES = join(import.meta.dir, "../../../../test/fixtures");
const speed = Number(process.env.FAKE_CLAUDE_SPEED ?? "1");
const logPath = process.env.FAKE_CLAUDE_LOG;
const args = process.argv.slice(2);
const argOf = (name: string) => {
  const at = args.indexOf(name);
  return at < 0 ? args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1) : args[at + 1];
};
const AGENT = argOf("--agent") ?? "cos";
const SESSION = argOf("--resume") ?? crypto.randomUUID();
const TITLING = args.includes("--no-session-persistence");

type Message = Record<string, unknown>;
type Letter = { uuid: string; text: string };
type ToolResult = { text: string; isError: boolean };
type HookMatcher = { matcher?: string; hookCallbackIds: string[] };

function log(line: string): void {
  if (logPath) appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`);
}

const PRINT = argOf("-p");
const ENTRYPOINT = PRINT === undefined ? "sdk-ts" : "sdk-cli";
const PROJECT = process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, "projects", process.cwd().replaceAll(/[^a-zA-Z0-9]/g, "-")) : undefined;

// 本物と同じ置き場に、サーバーが読む項目だけの記録を残す。
function record(entry: Message): void {
  if (PROJECT === undefined || TITLING) return;
  mkdirSync(PROJECT, { recursive: true });
  appendFileSync(join(PROJECT, `${SESSION}.jsonl`), `${JSON.stringify({ uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), isSidechain: false, entrypoint: ENTRYPOINT, sessionId: SESSION, cwd: process.cwd(), ...entry })}\n`);
}

function out(message: Message): void {
  if (message.type === "assistant" || message.type === "user") record({ type: message.type, message: message.message, uuid: message.uuid });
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

const replies = new Map<string, (response: Message) => void>();
const inbox: Letter[] = [];
let hooks: Record<string, HookMatcher[]> = {};
let agents: string[] = [];
let inputEnded = false;
let wakeInbox = () => {};
let unannounced: string[] = [];

const pause = (ms: number) => sleep(ms / speed);

function readInbox(during = false): Letter[] {
  const letters = inbox.splice(0);
  for (const { uuid, text } of letters) {
    record(during ? { type: "attachment", attachment: { type: "queued_command", prompt: text, source_uuid: uuid, commandMode: "prompt" } } : { type: "user", uuid, message: { role: "user", content: text } });
  }
  unannounced.push(...letters.map(({ uuid }) => uuid));
  return letters;
}

function message(body: Message): Message {
  return { parent_tool_use_id: null, session_id: SESSION, uuid: crypto.randomUUID(), ...body };
}

function init(): Message {
  return message({
    type: "system",
    subtype: "init",
    cwd: process.cwd(),
    tools: ["mcp__cos__start_bot"],
    mcp_servers: [{ name: "cos", status: "connected" }],
    model: "fake-claude",
    permissionMode: "bypassPermissions",
    apiKeySource: "none",
    claude_code_version: "2.1.358",
    agents,
  });
}

function assistant(content: Message[], stopReason: string | null): Message {
  const read = unannounced;
  unannounced = [];
  return message({
    type: "assistant",
    message: {
      id: `msg_fake_${crypto.randomUUID()}`,
      type: "message",
      role: "assistant",
      model: "fake-claude",
      content,
      stop_reason: stopReason,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
    ...(read.length > 0 && { user_message_uuids: read }),
  });
}

function result(text: string): Message {
  return message({
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 0,
    duration_api_ms: 0,
    num_turns: 1,
    result: text,
    stop_reason: "end_turn",
    total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
    modelUsage: {},
    permission_denials: [],
  });
}

async function write(text: string, chunk = 3, pauseMs = 70): Promise<void> {
  for (let i = 0; i < text.length; i += chunk) {
    out(message({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: text.slice(i, i + chunk) } } }));
    await pause(pauseMs);
  }
  out(assistant([{ type: "text", text }], "end_turn"));
}

function control(request: Message): Promise<Message> {
  const requestId = `fake-${crypto.randomUUID()}`;
  const { promise, resolve } = Promise.withResolvers<Message>();
  replies.set(requestId, resolve);
  out({ type: "control_request", request_id: requestId, request });
  return promise;
}

let rpcId = 0;
async function mcp(method: string, params: Message = {}): Promise<Message> {
  const response = await control({ subtype: "mcp_message", server_name: "cos", message: { jsonrpc: "2.0", id: ++rpcId, method, params } });
  const reply = response.mcp_response as { result?: Message; error?: { message: string } } | undefined;
  if (!reply?.result) throw new Error(`MCP の ${method} が失敗した: ${reply?.error?.message ?? JSON.stringify(response)}`);
  return reply.result;
}

let connected = false;
async function callCos(name: string, input: Message): Promise<ToolResult> {
  if (!connected) {
    await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "1" } });
    await control({ subtype: "mcp_message", server_name: "cos", message: { jsonrpc: "2.0", method: "notifications/initialized" } });
    connected = true;
  }
  const { content, isError } = (await mcp("tools/call", { name, arguments: input })) as { content: Array<{ text: string }>; isError?: boolean };
  return { text: content.map((block) => block.text).join("\n"), isError: isError === true };
}

async function runHooks(event: string, name: string, input: Message, toolUseId: string): Promise<void> {
  for (const { matcher, hookCallbackIds } of hooks[event] ?? []) {
    if (matcher !== undefined && !new RegExp(`^(?:${matcher})$`).test(name)) continue;
    for (const callbackId of hookCallbackIds) {
      await control({
        subtype: "hook_callback",
        callback_id: callbackId,
        tool_use_id: toolUseId,
        input: { hook_event_name: event, session_id: SESSION, transcript_path: "", cwd: process.cwd(), tool_name: name, tool_input: input, tool_use_id: toolUseId },
      });
    }
  }
}

// 道具を1回使う。本物と同じく、終わった直後の hook の間に届いた文を、次の区切りで読む。
async function use(name: string, input: Message, run: () => Promise<ToolResult>): Promise<ToolResult & { letters: Letter[] }> {
  const id = `toolu_fake_${crypto.randomUUID()}`;
  out(assistant([{ type: "tool_use", id, name, input }], "tool_use"));
  const done = await run();
  await runHooks(done.isError ? "PostToolUseFailure" : "PostToolUse", name, input, id);
  await sleep(50);
  out(message({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: done.text }], is_error: done.isError }] } }));
  return { ...done, letters: readInbox(true) };
}

const cos = (name: string, input: Message) => use(`mcp__cos__${name}`, input, () => callCos(name, input));
const startBot = (bot: string, title: string, prompt: string) => cos("start_bot", { bot, title, prompt });
const bash = (command: string, ms: number, output = "ok") =>
  use("Bash", { command }, async () => {
    await pause(ms);
    return { text: output, isError: false };
  });

const PLAIN = "どういたしまして。また何かあれば言って。\n\n- これは検証用の偽の返事\n- 文は少しずつ流れる";
const SLOW = "ゆっくり書いている。".repeat(60);
const LONG = Array.from({ length: 30 }, (_, i) => `段落${i + 1}。長い返事の確かめに使う文を、画面の高さを超えるまで続けて書いている。`).join("\n\n");
const CROWD = 12;
const block = (code: string, language = "sh") => `\n\n\`\`\`${language}\n${code}\n\`\`\``;
const COMMANDS = [
  "試すコマンドです。",
  block("echo 始め\nsleep 3\necho 終わり", "bash"),
  block("ls /cos-no-such-directory"),
  block("echo 待つ\nsleep 30\necho ここは出ない", "zsh"),
  block(`for i in $(seq 1 200); do echo "行 $i"; done\necho ${"長いコマンドは折り返して全部出る ".repeat(4)}`),
  block("curl <アドレス>"),
  block("sudo ls /var/root"),
  block("echo abc\u202edef"),
  block("print(1)", "python"),
].join("");
// 改行を含み、省いて受け取る長さ（120字）も箱の幅も超えるコマンド。
const LONG_COMMAND = `echo ${"abcdefghij ".repeat(16)}\n  && echo ${"klmnopqrst ".repeat(8)}\n  && echo ここがコマンドの終わり`;
const SHORT_TOOLS = 3;
const LONG_TOOLS = 25;

async function finish(text: string): Promise<void> {
  await write(text);
  out(result(text));
}

// 「あいまい <語>」には、その語がある会話の番号を返す。
async function search(prompt: string): Promise<void> {
  const [, query = "", material = ""] = /^<query>(.*?)<\/query>\n([\s\S]*)$/.exec(prompt) ?? [];
  log(`search ${query}`);
  if (query.includes("ゆっくり")) await pause(4000);
  if (query.includes("上限")) return replay("sdk-usage-limit.jsonl", resetsLater);
  const word = /あいまい (\S+)/.exec(query)?.[1];
  const found = material.split(/^## /m).slice(1).flatMap((block) => (word && block.includes(word) ? [`${parseInt(block, 10)}|偽の理由`] : []));
  out(result(found.slice(0, 5).join("\n") || "NONE"));
}

// ランチャーの送り先の呼び出し。「あいまい <語>」には、その語がある会話を続き先として返す。
async function suggest(prompt: string): Promise<void> {
  const [, material = "", input = ""] = /^<threads>\n([\s\S]*)<\/threads>\n<input>(.*)<\/input>$/.exec(prompt) ?? [];
  log(`suggest ${input}`);
  if (input.includes("ゆっくり")) await pause(4000);
  if (input.includes("上限")) return replay("sdk-usage-limit.jsonl", resetsLater);
  if (input.includes("壊れた答え")) return void out(result("わかりません"));
  const word = /あいまい (\S+)/.exec(input)?.[1];
  // 後から出来た会話にも同じ語があるので、いちばん古い会話を返す。
  const found = material.split(/^## /m).slice(1).findLast((block) => word && block.includes(word));
  out(result(`${found ? parseInt(found, 10) : "NONE"}\nNEAR -`));
}

async function replyAsCos(letters: Letter[]): Promise<void> {
  const text = letters.at(-1)!.text;
  if (TITLING && text.startsWith("<query>")) return search(text);
  if (TITLING && text.startsWith("<threads>")) return suggest(text);
  // 会話の題を作る呼び出し。記録を残さない指定で来る。「題の確かめ」を含む会話にだけ題を返し、ほかは今の題のままにする。
  if (TITLING) return void out(result(text.includes("題の確かめ") ? "偽の題" : "NONE"));
  await pause(200);
  if (text.startsWith("【サーバーからの知らせ】持ち主が")) return finish("コマンドの結果を受け取った。");
  if (text.startsWith("【サーバーからの知らせ】")) return finish("botの報告が届いた。まとめるとこうなる。");
  if (text.includes("コマンド例")) return finish(COMMANDS);
  if (text.includes("上限")) {
    await replay("sdk-usage-limit.jsonl", resetsLater);
    return;
  }
  if (text.includes("長いコマンド")) {
    await startBot("char-counter", "長いコマンド", "長いコマンドを打つ");
    return finish("char-counter に任せた。");
  }
  if (text.includes("三段")) {
    await startBot("deep-director", "三段の依頼", "長い三段の仕事を、下のマネージャーに渡す");
    return finish("三段に任せた。");
  }
  if (text.includes("マネージャー")) {
    await startBot("counter-manager", "文字数と逆順", "2件をワーカーに分けて調べる");
    return finish("マネージャーに任せた。");
  }
  if (text.includes("同時")) {
    await startBot("char-counter", "文字数", "「こんにちは世界」の文字数を数える");
    await startBot("reverser", "逆順", "abcdef を逆順にする");
    return finish("2体に任せた。");
  }
  if (text.includes("3体")) {
    for (const nth of [1, 2, 3]) await startBot("char-counter", `${nth}件目`, `長い仕事の${nth}件目`);
    return finish("3体に任せた。");
  }
  if (text.includes("止められる")) {
    await startBot("no-such-bot", "止められる", "文字数を数える");
    return finish("その bot は呼べなかった。");
  }
  if (text.startsWith("出荷して ")) {
    await startBot("char-counter", "出荷する仕事", text);
    return finish("出荷を任せた。");
  }
  if (text.includes("失敗する")) {
    await startBot("char-counter", "失敗する仕事", "失敗する");
    return finish("1体に任せた。");
  }
  if (text.includes("大勢")) {
    await pause(3000);
    for (let nth = 1; nth <= CROWD; nth++) {
      await startBot("char-counter", `${nth}件目`, `${22 + nth}秒かかる仕事`);
      await pause(nth <= 2 ? 2000 : 200);
    }
    return finish("全員に任せた。");
  }
  if (text.includes("伝えて")) {
    const { text: listing } = await cos("list_bots", {});
    const id = /id=(b-[\w-]+)/.exec(listing)?.[1];
    if (!id) return finish("bot がいない。");
    await cos("tell_bot", { id, text: "追加で、文字の種類も数える" });
    return finish("伝えた。");
  }
  if (text.includes("道具")) {
    for (let nth = 1; nth <= 6; nth++) {
      await write(`${nth}回目を調べる。`);
      const { letters: added } = await use("mcp__cos__add_bot", { nth }, async () => {
        await pause(1500);
        return { text: "ok", isError: false };
      });
      for (const letter of added) await write(`途中で読んだ: ${letter.text}`);
    }
    return finish("調べ終わった。");
  }
  if (text.includes("長文")) {
    await write(LONG, 12, 80);
    out(result(LONG));
    return;
  }
  if (text.includes("ゆっくり")) {
    await write(SLOW, 4, 250);
    out(result(SLOW));
    return;
  }
  return finish(PLAIN);
}

async function replyAsBot(letters: Letter[]): Promise<void> {
  const text = letters.at(-1)!.text;
  await pause(300);
  if (text.startsWith("【サーバーからの知らせ】")) return finish("ワーカーの報告を受け取った。");
  if (AGENT === "deep-director") {
    await startBot("deep-manager", "中段の仕事", "長い中段の仕事を、下のワーカーに渡す");
    return finish("中段に渡した。");
  }
  if (AGENT === "deep-manager") {
    await startBot("deep-worker", "末端の仕事", "長い末端の仕事。控えのファイルを作ってから数える");
    const { text: listing } = await cos("list_bots", {});
    const id = /id=(b-[\w-]+)/.exec(listing)?.[1];
    if (id) await cos("tell_bot", { id, text: "追加で、文字の種類も数える" });
    return finish("末端に渡した。");
  }
  if (AGENT === "counter-manager") {
    await startBot("count-worker", "文字数", "「こんにちは世界」の文字数を数える");
    await startBot("reverse-worker", "逆順", "abcdef を逆順にする");
    return finish("ワーカーに分けた。");
  }
  if (text.includes("長いコマンドを打つ")) {
    for (const command of [LONG_COMMAND, "printf 1", "printf 2"]) await bash(command, 8000);
    return finish("打ち終わった。");
  }
  if (text.includes("失敗する")) {
    await bash("printf 失敗", 1000);
    out(message({ ...result(""), subtype: "error_during_execution", is_error: true, errors: ["検証用の失敗\n2行目"] }));
    return;
  }
  // 作った worktree と PR を、本物と同じ道具の結果として残す。置き場は台本が先に作る。
  const shipped = /^出荷して (\S+)/.exec(text)?.[1];
  if (shipped) {
    await bash(`git -C ${shipped}/demo worktree add -b fix ${shipped}/demo.wt/fix origin/main`, 300);
    await bash("gh pr create -R alice/demo --title x --body-file body.md", 300, "https://github.com/alice/demo/pull/7");
    return finish("PR を出した。");
  }
  const seconds = /(\d+)秒かかる/.exec(text);
  if (seconds) {
    await bash("printf 数える", Number(seconds[1]) * 1000);
    return finish("7文字");
  }
  if (text.includes("控えのファイル")) {
    await use("Write", { file_path: "notes/count.md", content: "数えた結果の控え" }, async () => ({ text: "ok", isError: false }));
  }
  const count = text.includes("長い") ? LONG_TOOLS : SHORT_TOOLS;
  for (let nth = 1; nth <= count; nth++) {
    const { letters: added } = await bash(`printf ${nth}`, 1800);
    for (const letter of added) await write(`追加の指示を読んだ: ${letter.text}`);
  }
  return finish(AGENT === "reverse-worker" || AGENT === "reverser" ? "fedcba" : "7文字");
}

async function nextLetters(): Promise<Letter[]> {
  while (inbox.length === 0 && !inputEnded) {
    await new Promise<void>((resolve) => {
      wakeInbox = resolve;
    });
  }
  await sleep(50);
  return readInbox();
}

// API に届かないまま諦めた返事。形は test/api-retry.test.ts と同じ。
function connectionLost(): void {
  const text = "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)";
  out({ ...assistant([{ type: "text", text }], "stop_sequence"), error: "server_error", api_error: "connection_failed", api_error_params: { connection: "network", connection_code: "ENOTFOUND" } });
  out({ ...result(text), is_error: true, api_error_status: null, terminal_reason: "api_error", stop_reason: "stop_sequence" });
}

// 「切れる」は道具を1回使った後に失敗し、やり直すと終わる。「ずっと切れる」は、やり直しても失敗する。
// 1番ごとに別のプロセスなので、どちらの依頼だったかは、続きのセッションの記録で見分ける。
async function cutOff(letters: Letter[]): Promise<boolean> {
  const text = letters.map((letter) => letter.text).join("\n");
  const retried = text.includes("「もう一度試す」");
  const past = retried && PROJECT !== undefined ? readFileSync(join(PROJECT, `${SESSION}.jsonl`), "utf8") : "";
  if (!retried && !text.includes("切れる")) return false;
  if (retried && !past.includes("切れる")) return false;
  if (!retried) await bash("echo 一度だけ", 300);
  else await pause(3000);
  if (!retried || past.includes("ずっと切れる")) connectionLost();
  else {
    await write("続きから終えました。");
    out(result("続きから終えました。"));
  }
  return true;
}

async function live(): Promise<void> {
  let introduced = false;
  for (let letters = await nextLetters(); letters.length > 0; letters = await nextLetters()) {
    if (!introduced) out(init());
    introduced = true;
    for (const letter of letters) log(`${AGENT} prompt ${JSON.stringify(letter)}`);
    if (AGENT === "cos" && (await cutOff(letters))) continue;
    await (AGENT === "cos" ? replyAsCos(letters) : replyAsBot(letters));
  }
}

function textOf(input: Message): string {
  const content = (input.message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block: { type?: string; text?: string }) => (block.type === "text" ? (block.text ?? "") : "")).join("");
}

// 画面で選べる物の見本。haiku は、effort に対応しないモデルの見本にしている。
const EFFORTS = { supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] };
const MODELS = [
  { value: "default", resolvedModel: "claude-opus-fake", displayName: "Default", description: "", ...EFFORTS },
  { value: "opus", resolvedModel: "claude-opus-fake", displayName: "Opus Fake", description: "", ...EFFORTS },
  { value: "sonnet", resolvedModel: "claude-sonnet-fake", displayName: "Sonnet Fake", description: "", ...EFFORTS },
  { value: "haiku", resolvedModel: "claude-haiku-fake", displayName: "Haiku Fake", description: "" },
];

function receive(input: Message): void {
  if (input.type === "control_response") {
    const response = input.response as { request_id: string; subtype: string; response?: Message; error?: string };
    if (response.subtype !== "success") log(`error control ${response.error}`);
    replies.get(response.request_id)?.(response.response ?? {});
    replies.delete(response.request_id);
  } else if (input.type === "control_request") {
    const request = input.request as { subtype: string; hooks?: Record<string, HookMatcher[]> };
    if (request.subtype === "initialize") hooks = request.hooks ?? {};
    out({ type: "control_response", response: { subtype: "success", request_id: input.request_id, response: { hook_on_failure_supported: true, settings_applied: true, models: MODELS } } });
  } else if (input.type === "user") {
    inbox.push({ uuid: String(input.uuid), text: textOf(input) });
    wakeInbox();
  }
}

log(`${AGENT} argv ${JSON.stringify(args)}`);
if (PRINT !== undefined) {
  const reply = `ターミナルで答えた: ${PRINT}`;
  record({ type: "user", message: { role: "user", content: PRINT } });
  record({ type: "assistant", message: { model: "fake-claude", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: reply }] } });
  console.log(reply);
  process.exit(0);
}
agents = [...new Set(["cos", AGENT])];
live().then(
  () => process.exit(0),
  (error: unknown) => {
    log(`error ${AGENT} ${String(error)}`);
    process.exit(1);
  },
);

let buffer = "";
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  const lines = buffer.split("\n");
  buffer = lines.pop()!;
  for (const line of lines) if (line.trim() !== "") receive(JSON.parse(line) as Message);
}
inputEnded = true;
wakeInbox();
