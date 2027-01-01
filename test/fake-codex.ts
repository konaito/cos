// codex app-server の偽物。実物は呼ばない。渡された引数と要求は、置き場の1行ごとの記録に残す。
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [dir, ...args] = process.argv.slice(2) as [string, ...string[]];
const note = (entry: object) => appendFileSync(join(dir, "seen.jsonl"), `${JSON.stringify(entry)}\n`);
const mode = existsSync(join(dir, "mode.json")) ? (JSON.parse(readFileSync(join(dir, "mode.json"), "utf8")) as Record<string, unknown>) : {};

if (args[0] === "--version") {
  console.log(`codex-cli ${mode.version ?? "0.180.0"}`);
  process.exit(0);
}
if (args[0] === "debug") {
  console.log(JSON.stringify({ models: [{ slug: "m1", shell_type: "unified_exec", tool_mode: "code_mode_only", multi_agent_version: "v2", experimental_supported_tools: ["clock"], apply_patch_tool_type: "freeform" }] }));
  process.exit(0);
}

note({ args, env: Object.keys(process.env).filter((key) => /^(OPENAI_|CODEX_)/.test(key)), home: process.env.CODEX_HOME, userHome: process.env.HOME });
const out = (message: object): void => void process.stdout.write(`${JSON.stringify(message)}\n`);
const trusted = args.some((arg) => arg.startsWith("hooks.state=") && arg.includes("sha256:fake"));
const THREAD = "thread-1";
const pending = new Map<number, (result: any) => void>();
const steered: string[] = [];
let next = 100;

const ask = (tool: string, input: object) =>
  new Promise<any>((resolve) => {
    pending.set(++next, resolve);
    out({ id: next, method: "item/tool/call", params: { threadId: THREAD, turnId: "turn-1", callId: `call-${next}`, namespace: null, tool, arguments: input } });
  });
const notify = (method: string, params: object) => out({ method, params: { threadId: THREAD, ...params } });
const completed = (status: string, error: object | null = null) => notify("turn/completed", { turn: { id: "turn-1", status, error } });
const say = (text: string) => notify("item/completed", { turnId: "turn-1", item: { type: "agentMessage", id: "m", text } });

async function turn(text: string): Promise<void> {
  const [word, ...rest] = text.split(" ");
  if (word === "run" || word === "tool") {
    const [tool, input] = word === "run" ? ["cos_shell", { command: rest.join(" ") }] : [rest[0]!, JSON.parse(rest.slice(1).join(" ") || "{}")];
    const answered = await ask(tool, input);
    say(`${answered.success ? "ok" : "ng"}: ${answered.contentItems[0].text}`);
  } else if (word === "hang") {
    notify("item/agentMessage/delta", { delta: "途中" });
    return;
  } else if (word === "limit") return completed("failed", { message: "limit", codexErrorInfo: "usageLimitExceeded" });
  else if (word === "expired") return completed("failed", { message: "expired", codexErrorInfo: "unauthorized" });
  else if (word === "die") process.exit(1);
  else say([text, ...steered].join(" + "));
  completed("completed");
}

const window = { usedPercent: mode.full ? 100 : 1, windowDurationMins: 300, resetsAt: 2_000_000_000 };
const answers: Record<string, (params: any) => unknown> = {
  initialize: () => ({}),
  "hooks/list": () => ({ data: [{ hooks: [{ key: "k", currentHash: "sha256:fake", source: "sessionFlags", eventName: "preToolUse", enabled: true, trustStatus: trusted && !mode.untrusted ? "trusted" : "untrusted" }] }] }),
  "mcpServerStatus/list": () => ({ data: mode.mcp ? [{ name: "someone" }] : [] }),
  "account/read": () => ({ account: existsSync(join(process.env.CODEX_HOME!, "auth.json")) ? { type: mode.account ?? "chatgpt" } : null }),
  "account/rateLimits/read": () => ({ ordinaryUsageAllowed: !mode.full, rateLimits: { primary: window, secondary: null } }),
  "model/list": () => ({ data: [{ model: "m1", displayName: "M1", hidden: false, isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "ultra" }] }, { model: "m2", displayName: "M2", hidden: true, isDefault: false, supportedReasoningEfforts: [] }] }),
  "thread/start": (params) => ({ thread: { id: THREAD }, model: "m1", approvalPolicy: params.approvalPolicy, sandbox: { type: mode.open ? "dangerFullAccess" : "readOnly" } }),
  "thread/resume": (params) => ({ thread: { id: params.threadId }, model: "m1", approvalPolicy: params.approvalPolicy, sandbox: { type: "readOnly" } }),
  "turn/start": (params) => {
    setTimeout(() => void turn(params.input.map((each: any) => each.text).join("\n")), 5);
    return { turn: { id: "turn-1" } };
  },
  "turn/steer": (params) => (steered.push(...params.input.map((each: any) => each.text)), { turnId: "turn-1" }),
  "turn/interrupt": () => (setTimeout(() => completed("interrupted"), 5), {}),
};

let buffer = "";
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  const lines = buffer.split("\n");
  buffer = lines.pop()!;
  for (const line of lines) {
    const message = JSON.parse(line) as { id?: number; method?: string; params?: any; result?: any };
    if (message.method === undefined) pending.get(message.id!)?.(message.result);
    else if (message.id !== undefined) {
      note({ method: message.method, params: message.params });
      out({ id: message.id, result: answers[message.method]?.(message.params) });
    }
  }
}
process.exit(0);
