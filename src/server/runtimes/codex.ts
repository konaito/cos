// codex の実行。codex app-server を1番ごとに起こす。確かめたことは docs/providers/codex.md にある。
import type { SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { ModelOption, ProviderTrouble } from "../../shared/protocol.ts";
import { CHECK } from "../confine.ts";
import type { Config } from "../config.ts";
import type { Session } from "../execguard/judge.ts";
import { unguarded } from "../execguard/install.ts";
import { providersDir } from "../guard.ts";
import { imageBlock } from "../images.ts";
import { fileNote } from "../uploads.ts";
import type { Letter } from "../mail.ts";
import { connect, type Rpc } from "./codex-rpc.ts";
import { CODEX_TOOLS, LOCAL_TOOLS, runLocal, shellOf, type Done } from "./codex-tools.ts";
import { definitionAllows } from "./gate.ts";
import { providerEnv, providerHome, spawnProvider } from "./place.ts";
import { TroubleError, type Context, type Conversation, type PromptEnd, type Runtime } from "./types.ts";

// 道具の一覧と hook の動きを確かめた版。ほかの版は、道具が増えていても分からないので起こさない。
export const CODEX_VERSION = "0.180.0";
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CATALOG_MS = 60 * 60_000;
const COMMAND_TIMEOUT_MS = 60_000;
const STDERR_TAIL = 2000;

// codex の組み込みの道具と、利用者の物を読み込む仕組みを切る。
const DISABLED = ["shell_tool", "unified_exec", "multi_agent", "goals", "image_generation", "apps", "plugins", "remote_plugin", "view_image", "sleep_tool", "tool_suggest", "computer_use", "browser_use", "browser_use_external", "in_app_browser", "memories", "skill_mcp_dependency_install", "workspace_dependencies"];

const HOOK = `const input = await Bun.stdin.json();
if (!String(input.tool_name).startsWith("cos_")) {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "CoS の決まりで止めました: このプロバイダーでは、CoS が渡した道具だけを使えます" } }));
}
`;

const quoted = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;

export type CodexOptions = {
  // 利用者の codex のログインがある置き場。auth.json は読まず、リンクだけを張る。
  loginHome?: () => string;
  // codex を探す PATH。試験は COS_CODEX_PATH を空にして、実物を起こさない。
  path?: () => string | undefined;
};

type Place = { binary: string; home: string; cwd: string };

// HOME も置き場に向ける。利用者の ~/.agents/skills は、文の中の $名前 で指示に足される。codex はコマンドを動かさないので、bot の HOME は変わらない。
const codexEnv = (home: string) => ({ CODEX_HOME: home, HOME: join(home, "user") });

async function output(command: string[], env: Record<string, string>, cwd: string): Promise<string | undefined> {
  const child = Bun.spawn(command, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: COMMAND_TIMEOUT_MS, killSignal: "SIGKILL" });
  const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return code === 0 ? text : undefined;
}

// PATH には版の違う codex が並ぶことがあるので、順に版を聞く。
async function findCodex(path: string, env: Record<string, string>, cwd: string): Promise<string> {
  const seen: string[] = [];
  for (const dir of path.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, "codex");
    try {
      accessSync(candidate, constants.X_OK);
      if (!statSync(candidate).isFile()) continue;
    } catch {
      continue;
    }
    const version = /(\d+\.\d+\.\d+\S*)/.exec((await output([candidate, "--version"], env, cwd)) ?? "")?.[1];
    if (version === CODEX_VERSION) return candidate;
    seen.push(version ?? "版が分からない物");
  }
  const message = seen.length > 0 ? `PATH の codex は ${[...new Set(seen)].join("、")} で、CoS が確かめた ${CODEX_VERSION} がありません` : `codex のコマンドが PATH にありません。codex ${CODEX_VERSION} を入れてから送り直してください`;
  throw new TroubleError({ kind: "missing", message });
}

function replace(file: string, text: string): void {
  const draft = `${file}.${crypto.randomUUID()}`;
  writeFileSync(draft, text);
  renameSync(draft, file);
}

// 道具を増やす項目をモデルの一覧から外すと、渡した道具と、質問の道具だけが残る。
function trimmed(catalog: string): string {
  const parsed = JSON.parse(catalog) as { models: Record<string, unknown>[] };
  if (!Array.isArray(parsed.models) || parsed.models.length === 0) throw new Error("codex のモデルの一覧を読み取れません");
  const models = parsed.models.map((model) => ({ ...model, tool_mode: "direct", multi_agent_version: "disabled", experimental_supported_tools: [], shell_type: "disabled", apply_patch_tool_type: null, supports_search_tool: false, use_responses_lite: false }));
  return JSON.stringify({ ...parsed, models });
}

// 置き場はコマンドの文で名前を挙げた書き込みしか止まらないので、codex が起動で読む物は毎回消す。
const LOADED_AT_START = ["config.toml", "hooks.json", "AGENTS.md", "AGENTS.override.md", join("user", ".agents"), join("user", ".codex"), join("cwd", ".codex"), "skills"];

// codex はリンクの先を書き直すので、ログインの更新は利用者の側に残る。
function linkLogin(login: string, source: string): void {
  const found = lstatSync(login, { throwIfNoEntry: false });
  // 普通のファイルは、更新されたログインかもしれないので、消さない。
  if (found && !found.isSymbolicLink()) throw new TroubleError({ kind: "logged_out", message: `${login} がリンクではなくなっているので、始めません。codex が更新したログインが入っているかもしれないので、消さずに中身を確かめてください` });
  if (found && readlinkSync(login) === source) return;
  if (found) rmSync(login, { force: true });
  if (existsSync(source)) symlinkSync(source, login);
}

// 置き場のファイルは書き換えられても使わないように、一覧はサーバーが覚える。
const catalogs = new Map<string, { at: number; text: string }>();

// 利用者の config.toml、MCP、記憶を読ませない置き場。
async function prepare(config: Config, { loginHome, path }: Required<CodexOptions>): Promise<Place> {
  const home = providerHome(config, "codex");
  const cwd = join(home, "cwd");
  // 差し替えられたリンクをたどると、下の削除が利用者の物に届く。
  for (const dir of [providersDir(config.home), home, cwd, codexEnv(home).HOME]) {
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(dir, { force: true });
  }
  mkdirSync(cwd, { recursive: true });
  mkdirSync(codexEnv(home).HOME, { recursive: true });
  for (const name of LOADED_AT_START) rmSync(join(home, name), { recursive: true, force: true });
  const env = { ...providerEnv(process.env), ...codexEnv(home) };
  const binary = await findCodex(path() ?? "", env, cwd);
  linkLogin(join(home, "auth.json"), join(loginHome(), "auth.json"));

  replace(join(home, "hook.js"), HOOK);
  let catalog = catalogs.get(home);
  if (!catalog || Date.now() - catalog.at > CATALOG_MS) {
    const listed = await output([binary, "debug", "models"], env, cwd);
    if (listed === undefined) throw new Error("codex のモデルの一覧を取れません");
    catalog = { at: Date.now(), text: trimmed(listed) };
    catalogs.set(home, catalog);
  }
  replace(join(home, "models.json"), catalog.text);
  return { binary, home, cwd };
}

function argsOf({ home }: Place, state: string | undefined): string[] {
  const command = [quoted(process.execPath), "--no-env-file", "--config=/dev/null", quoted(join(home, "hook.js"))].join(" ");
  const settings = [
    `hooks.PreToolUse=[{hooks=[{type="command",command=${JSON.stringify(command)},timeout=30,onFailure="block"}]}]`,
    ...(state ? [`hooks.state={${state}}`] : []),
    'web_search="disabled"',
    "skills.include_instructions=false",
    "project_doc_max_bytes=0",
    // codex の sandbox と作業場所の説明は、CoS の道具には当てはまらないので渡さない。
    "include_permissions_instructions=false",
    "include_environment_context=false",
    "include_collaboration_mode_instructions=false",
    'cli_auth_credentials_store="file"',
    `model_catalog_json=${JSON.stringify(join(home, "models.json"))}`,
  ];
  return ["app-server", ...DISABLED.flatMap((name) => ["--disable", name]), ...settings.flatMap((each) => ["-c", each])];
}

type Server = { rpc: Rpc; stderr: () => string; close: () => Promise<void> };

function spawn(config: Config, place: Place, session: Session, state: string | undefined): Server {
  let stderr = "";
  const kill = new AbortController();
  const child: SpawnedProcess = spawnProvider(config, { command: place.binary, args: argsOf(place, state), cwd: place.cwd, env: codexEnv(place.home), signal: kill.signal }, session, (data) => (stderr = (stderr + data).slice(-STDERR_TAIL)));
  const rpc = connect(child);
  const { pid } = child as unknown as { pid?: number };
  return {
    rpc,
    stderr: () => stderr.trim(),
    async close() {
      kill.abort();
      if (pid !== undefined) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // もう終わっている。
        }
      }
      await Promise.race([rpc.closed, Bun.sleep(3000)]);
    },
  };
}

type Hook = { key: string; currentHash: string; source: string; eventName: string; enabled: boolean; trustStatus: string };

const trust = new Map<string, string>();

// 信頼していない hook は黙って飛ばされるので、trusted と確かめられなければ番を始めない。
async function launch(config: Config, place: Place, session: Session): Promise<Server> {
  for (let attempt = 0; ; attempt++) {
    const server = spawn(config, place, session, trust.get(place.home));
    try {
      await server.rpc.initialize();
      const listed = (await server.rpc.call("hooks/list", { cwds: [place.cwd] })) as { data: { hooks: Hook[] }[] };
      const ours = listed.data.flatMap(({ hooks }) => hooks).filter((hook) => hook.source === "sessionFlags" && hook.eventName === "preToolUse");
      if (ours.length === 1 && ours[0]!.enabled && ours[0]!.trustStatus === "trusted") {
        const mcp = (await server.rpc.call("mcpServerStatus/list", {})) as { data: { name: string }[] };
        if (mcp.data.length > 0) throw new Error(`codex に CoS の知らない MCP（${mcp.data.map(({ name }) => name).join("、")}）があるので、始めません`);
        return server;
      }
      if (attempt > 0 || ours.length !== 1) throw new Error(`codex の hook を信頼済みにできないので、始めません ${server.stderr()}`);
      trust.set(place.home, ours.map((hook) => `${JSON.stringify(hook.key)}={trusted_hash=${JSON.stringify(hook.currentHash)}}`).join(","));
    } catch (error) {
      await server.close();
      throw error;
    }
    await server.close();
  }
}

type Window = { usedPercent: number; resetsAt: number | null } | null;
type Limits = { ordinaryUsageAllowed: boolean | null; rateLimits: { primary: Window; secondary: Window } };

const LOGGED_OUT: ProviderTrouble = { kind: "logged_out", message: "codex のログインがありません。ターミナルで codex login をしてから送り直してください" };

async function limitsOf(rpc: Rpc): Promise<{ allowed: boolean; resetsAt?: number }> {
  try {
    const { ordinaryUsageAllowed, rateLimits } = (await rpc.call("account/rateLimits/read")) as Limits;
    const full = [rateLimits.primary, rateLimits.secondary].flatMap((window) => (window && window.usedPercent >= 100 && window.resetsAt ? [window.resetsAt] : []));
    return { allowed: ordinaryUsageAllowed !== false, resetsAt: full.length > 0 ? Math.max(...full) : (rateLimits.primary?.resetsAt ?? undefined) };
  } catch (error) {
    console.warn(`codex の利用枠を読めなかった: ${String(error)}`);
    return { allowed: true };
  }
}

async function requireLogin(rpc: Rpc): Promise<void> {
  const { account } = (await rpc.call("account/read", {})) as { account: { type: string } | null };
  if (!account) throw new TroubleError(LOGGED_OUT);
  // API の鍵のログインは、従量の課金になる。
  if (account.type !== "chatgpt") throw new TroubleError({ kind: "logged_out", message: "codex のログインが ChatGPT ではありません。サブスクリプションでログインし直してください" });
}

const limitTrouble = (resetsAt?: number): ProviderTrouble => ({ kind: "usage_limit", message: "codex の利用上限に達しています", resetsAt });

type TurnError = { message?: string; codexErrorInfo?: unknown } | null;

async function endOf(rpc: Rpc, status: string, error: TurnError): Promise<PromptEnd> {
  if (status === "completed") return { status: "done" };
  if (status === "interrupted") return { status: "interrupted" };
  const info = error?.codexErrorInfo;
  if (typeof info === "string" && (info === "usageLimitExceeded" || info.endsWith("SpendLimitExceeded"))) {
    return { status: "error", trouble: limitTrouble((await limitsOf(rpc)).resetsAt) };
  }
  if (info === "unauthorized") return { status: "error", trouble: LOGGED_OUT };
  return { status: "error", detail: error?.message ?? "codex の番が失敗しました" };
}

// 作業場所の設定の hook と deny は、claude なら窓口と柵のある bot に掛かる。codex では掛けられないので、あれば始めない。
function refuseProjectRules(space: string): void {
  for (const name of ["settings.json", "settings.local.json"]) {
    const file = join(space, ".claude", name);
    if (!existsSync(file)) continue;
    const found = JSON.parse(readFileSync(file, "utf8")) as { hooks?: object; permissions?: { deny?: unknown[]; ask?: unknown[] } };
    if (Object.keys(found.hooks ?? {}).length > 0 || found.permissions?.deny?.length || found.permissions?.ask?.length) {
      throw new Error(`作業場所の .claude/${name} の hook と deny は codex では掛けられないので、codex では始めません。cam を選んでください`);
    }
  }
}

const deskName = (name: string) => `cos_${name.replace(/^mcp__cos__/, "")}`;

const guidance = (space: string) =>
  `# この実行の道具\n\n今日は ${new Date().toLocaleDateString("sv-SE")} です。作業場所は ${space} です。使える道具は cos_ で始まるものだけです。指示の文にある Bash は cos_shell、Read は cos_read、Write は cos_write、Edit は cos_edit、start_bot などは cos_start_bot などを指します。Grep と Glob は cos_shell の rg と find を使います。Web の検索とスキルは使えません。`;

// cos_read は文字として読むので、PDF の中身は取り出せない。
const NO_PDF = "（この実行では PDF の中身を読めない。読めないことを持ち主に伝える）";

export function inputOf(home: string, letters: Letter[]) {
  return letters.flatMap(({ text, images = [], files = [] }) => [
    ...images.map((name) => {
      const block = imageBlock(home, name);
      return block ? { type: "image", url: `data:${block.source.media_type};base64,${block.source.data}` } : { type: "text", text: `（添えた画像 ${name} が手元に無く、渡せなかった）`, text_elements: [] };
    }),
    ...(files.length === 0 ? [] : [{ type: "text", text: [fileNote(home, files), ...(files.some(({ stored }) => stored.endsWith(".pdf")) ? [NO_PDF] : [])].join("\n"), text_elements: [] }]),
    ...(text === "" ? [] : [{ type: "text", text, text_elements: [] }]),
  ]);
}

async function openThread(rpc: Rpc, cwd: string, context: Context, developerInstructions: string, dynamicTools: object[]) {
  const { request, resume } = context;
  const common = { cwd, model: request.chosen?.model, approvalPolicy: "never", sandbox: "read-only", developerInstructions };
  const resumed = resume === undefined ? undefined : await rpc.call("thread/resume", { threadId: resume, ...common }).catch((error: unknown) => console.warn(`codex の会話 ${resume} を続けられないので、新しく始める: ${String(error)}`));
  const opened = resumed ?? (await rpc.call("thread/start", { ...common, dynamicTools }));
  if (opened.approvalPolicy !== "never" || opened.sandbox?.type !== "readOnly") throw new Error("codex に承認と sandbox の指定が掛かっていないので、始めません");
  return { threadId: opened.thread.id as string, model: opened.model as string | undefined };
}

async function converse(config: Config, place: Place, context: Context): Promise<Conversation> {
  const { request, instructions, desk, callDesk, judge, shellEnv, emit } = context;
  const allowed = definitionAllows(config, request);
  const offered = [
    ...Object.entries(LOCAL_TOOLS)
      .filter(([, { claude }]) => allowed(claude))
      .map(([name, { description, inputSchema }]) => ({ type: "function", name, description, inputSchema })),
    ...desk.filter(({ name }) => allowed(name)).map(({ name, description, inputSchema }) => ({ type: "function", name: deskName(name), description, inputSchema })),
  ];

  const server = await launch(config, place, request);
  const { rpc } = server;
  const shell = shellOf(config, shellEnv, request);
  const close = async () => {
    shell.killAll();
    await server.close();
  };
  try {
    await requireLogin(rpc);
    const limits = await limitsOf(rpc);
    if (!limits.allowed) throw new TroubleError(limitTrouble(limits.resetsAt));
    // 包みを通ったと分かるまで、柵は包みが効いていると扱わない。
    if (shellEnv.CLAUDE_CODE_SHELL_PREFIX) await shell.run(CHECK, config.space);
    const { threadId, model } = await openThread(rpc, place.cwd, context, `${instructions}\n\n${guidance(config.space)}`, offered);

    let turnId: string | undefined;
    let interrupted = false;
    let finish: ((end: Promise<PromptEnd> | PromptEnd) => void) | undefined;
    const done = (end: Promise<PromptEnd> | PromptEnd) => {
      finish?.(end);
      finish = undefined;
      turnId = undefined;
    };

    const reply = (id: string, { output: text, isError }: Done) => {
      emit({ kind: "tool_result", id, output: text, isError });
      return { success: !isError, contentItems: [{ type: "inputText", text }] };
    };
    rpc.onRequest((method, params) => {
      if (method !== "item/tool/call") return undefined;
      return (async () => {
        const { tool, arguments: input, callId } = params as { tool: string; arguments: unknown; callId: string };
        const own = desk.find(({ name }) => deskName(name) === tool);
        if (own) {
          emit({ kind: "tool_call", id: callId, name: own.name, input });
          const answered = await callDesk(own.name, input);
          return reply(callId, { output: answered.text, isError: answered.isError });
        }
        const shown = Object.hasOwn(CODEX_TOOLS, tool) ? CODEX_TOOLS[tool]!({ name: tool, input })?.[0] : undefined;
        emit({ kind: "tool_call", id: callId, name: shown?.tool ?? tool, input: shown?.input ?? input });
        const ruling = await judge({ name: tool, input });
        if (!ruling.allow) return reply(callId, { output: ruling.reason, isError: true });
        if (interrupted) return reply(callId, { output: "止められたので、実行していません", isError: true });
        return reply(callId, await runLocal(shell, ruling.calls[0]!, config.space));
      })();
    });
    rpc.onNotification((method, params) => {
      if (params?.threadId !== threadId) return;
      if (method === "item/agentMessage/delta") emit({ kind: "text_delta", delta: params.delta });
      if (method === "item/completed" && params.item.type === "agentMessage") emit({ kind: "text", text: params.item.text });
      if (method === "turn/started") turnId = params.turn.id;
      if (method === "turn/completed") done(endOf(rpc, params.turn.status, params.turn.error));
    });
    void rpc.closed.then(() => done({ status: "error", detail: `codex が番の途中で終わりました ${server.stderr()}` }));

    return {
      sessionId: threadId,
      model: request.chosen?.model ?? model,
      async prompt(letters) {
        const end = new Promise<PromptEnd>((resolve) => (finish = resolve));
        interrupted = false;
        try {
          const started = await rpc.call("turn/start", { threadId, input: inputOf(config.home, letters), model: request.chosen?.model, effort: request.chosen?.effort, approvalPolicy: "never" });
          if (finish) turnId = started.turn.id;
        } catch (error) {
          done({ status: "error", detail: String(error) });
        }
        return end;
      },
      async steer(letters) {
        if (turnId === undefined) return false;
        try {
          await rpc.call("turn/steer", { threadId, expectedTurnId: turnId, input: inputOf(config.home, letters) });
          return true;
        } catch {
          return false;
        }
      },
      async interrupt() {
        interrupted = true;
        shell.killAll();
        if (turnId === undefined) return done({ status: "interrupted" });
        await rpc.call("turn/interrupt", { threadId, turnId });
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export function codexRuntime({ loginHome = () => process.env.CODEX_HOME || join(homedir(), ".codex"), path = () => process.env.COS_CODEX_PATH ?? unguarded(process.env).PATH }: CodexOptions = {}): Runtime {
  const places = { loginHome, path };
  return {
    refuses: (target) => (target === "research" ? "調べものの役が使う Web の道具を、codex では渡していません" : undefined),
    note: `codex ${CODEX_VERSION} だけで動きます。使える道具は、シェル、ファイルの読み書き、CoS の道具です。Web の検索とスキル、定義の model と effort は使いません。利用者の codex のログインのファイルは、claude の bot と同じく、bot のコマンドから読めます。役によっては書き換えもできます`,
    async list(config) {
      const place = await prepare(config, places);
      const server = await launch(config, place, { bot: "codex" });
      try {
        await requireLogin(server.rpc);
        const { data } = (await server.rpc.call("model/list", {})) as { data: { model: string; displayName: string; hidden: boolean; isDefault: boolean; supportedReasoningEfforts: { reasoningEffort: string }[] }[] };
        const shown = data.filter(({ hidden }) => !hidden);
        const models: ModelOption[] = shown.map((each) => ({ value: each.model, label: each.displayName, efforts: each.supportedReasoningEfforts.map(({ reasoningEffort }) => reasoningEffort).filter((effort) => EFFORTS.includes(effort)) }));
        return { models, defaultModel: shown.find(({ isDefault }) => isDefault)?.model };
      } finally {
        await server.close();
      }
    },
    tools: CODEX_TOOLS,
    canRewrite: true,
    async open(config, context) {
      refuseProjectRules(config.space);
      return converse(config, await prepare(config, places), context);
    },
  };
}

export const codex: Runtime | undefined = codexRuntime();
