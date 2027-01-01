// codex に渡す道具。codex の組み込みの道具は切るので、コマンドもファイルの読み書きも、CoS のサーバーがここで動かす。
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Config } from "../config.ts";
import type { Session } from "../execguard/judge.ts";
import { spawnProvider } from "./place.ts";
import type { ClaudeCall, ToolCall, Translation } from "./types.ts";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const OUTPUT_LIMIT = 30_000;
const READ_LIMIT_BYTES = 5_000_000;
const READ_LINES = 2000;
// 親が終わった後も出力を持ち続ける子がいるので、長くは待たない。
const DRAIN_MS = 500;
const SHELL = "/bin/zsh";

const text = { type: "string" };
const integer = { type: "integer" };
const schema = (properties: object, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });

type Local = { claude: string; description: string; inputSchema: object };

export const LOCAL_TOOLS: Record<string, Local> = {
  cos_shell: {
    claude: "Bash",
    description: "zsh でコマンドを1回動かす。cd と変数は次の呼び出しに残らないので、場所は cwd で毎回指定する。timeout はミリ秒（既定 120000、最大 600000）",
    inputSchema: schema({ command: text, cwd: text, timeout: integer, description: text }, ["command"]),
  },
  cos_read: {
    claude: "Read",
    description: "テキストファイルを行番号つきで読む。file_path は絶対パス。offset は最初の行、limit は行数",
    inputSchema: schema({ file_path: text, offset: integer, limit: integer }, ["file_path"]),
  },
  cos_write: { claude: "Write", description: "ファイルを書く（上書き）。file_path は絶対パス", inputSchema: schema({ file_path: text, content: text }, ["file_path", "content"]) },
  cos_edit: {
    claude: "Edit",
    description: "ファイルの中の old_string を new_string に置き換える。file_path は絶対パス。old_string は、replace_all を付けなければ、1か所だけに当たる必要がある",
    inputSchema: schema({ file_path: text, old_string: text, new_string: text, replace_all: { type: "boolean" } }, ["file_path", "old_string", "new_string"]),
  },
};

const record = (value: unknown): Record<string, unknown> | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);

const translate = (tool: string) => (call: ToolCall): ClaudeCall[] | undefined => {
  const input = record(call.input);
  if (!input) return undefined;
  const { cwd, ...rest } = input;
  const at = cwd ?? call.cwd;
  if (at !== undefined && typeof at !== "string") return undefined;
  return [{ tool, input: rest, cwd: at }];
};

export const CODEX_TOOLS: Translation = Object.fromEntries(Object.entries(LOCAL_TOOLS).map(([name, { claude }]) => [name, translate(claude)]));

export type Done = { output: string; isError: boolean };

const clipped = (output: string) => (output.length > OUTPUT_LIMIT ? `${output.slice(0, OUTPUT_LIMIT)}\n（長いので、ここから後は省きました）` : output);

export type Shell = { run: (command: string, cwd: string, timeout?: number) => Promise<Done>; killAll: () => void };

// shellEnv があれば、claude の Bash と同じ包みの台本に通す。
export function shellOf(config: Config, shellEnv: Record<string, string>, session: Session): Shell {
  const running = new Set<number>();
  const kill = (pid: number) => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // もう終わっている。
    }
  };

  const run: Shell["run"] = async (command, cwd, timeout) => {
    const prefix = shellEnv.CLAUDE_CODE_SHELL_PREFIX;
    const limit = Math.min(timeout && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
    try {
      if (!statSync(cwd).isDirectory()) return { output: `${cwd} はディレクトリではありません`, isError: true };
    } catch {
      return { output: `${cwd} がありません`, isError: true };
    }
    let output = "";
    const child = spawnProvider(config, { command: prefix ?? SHELL, args: prefix ? [command] : ["-c", command], cwd, env: shellEnv, signal: new AbortController().signal }, session, (data) => (output += data)) as unknown as import("node:child_process").ChildProcess;
    const pid = child.pid;
    const exited = Promise.withResolvers<number | string>();
    const drained = Promise.withResolvers<void>();
    child.stdin?.on("error", () => {});
    child.stdin?.end();
    child.stdout?.on("data", (data) => {
      if (output.length <= OUTPUT_LIMIT) output += String(data);
    });
    child.on("close", () => drained.resolve());
    child.on("exit", (code, signal) => exited.resolve(code ?? signal ?? "unknown"));
    child.on("error", (error) => {
      output += error.message;
      exited.resolve("error");
      drained.resolve();
    });
    if (pid !== undefined) running.add(pid);
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      if (pid !== undefined) kill(pid);
    }, limit);
    const code = await exited.promise;
    clearTimeout(timer);
    await Promise.race([drained.promise, Bun.sleep(DRAIN_MS)]);
    child.stdout?.destroy();
    child.stderr?.destroy();
    const tail = late ? `\n（${limit} ミリ秒を超えたので止めました）` : code === 0 ? "" : `\n終了コード ${code}`;
    return { output: `${clipped(output)}${tail}`.trim(), isError: late || code !== 0 };
  };

  return { run, killAll: () => running.forEach(kill) };
}

function readText(path: string): string {
  const found = statSync(path);
  // パイプや端末を読むと、サーバーが止まる。
  if (!found.isFile()) throw new Error(`${path} は通常のファイルではありません`);
  if (found.size > READ_LIMIT_BYTES) throw new Error(`${path} は大きすぎます。cos_shell で一部を読んでください`);
  return readFileSync(path, "utf8");
}

// call は柵を通った物。パスは、柵が見たのと同じ文字列を開く。
export async function runLocal(shell: Shell, { tool, input, cwd }: ClaudeCall, space: string): Promise<Done> {
  const base = cwd ?? space;
  const path = () => resolve(base, String(input.file_path));
  try {
    if (tool === "Bash") return await shell.run(String(input.command), base, input.timeout as number | undefined);
    if (tool === "Read") {
      const lines = readText(path()).split("\n");
      const from = Math.max(1, Number(input.offset ?? 1));
      const shown = lines.slice(from - 1, from - 1 + Number(input.limit ?? READ_LINES));
      return { output: clipped(shown.map((line, index) => `${from + index}\t${line}`).join("\n")), isError: false };
    }
    if (tool === "Write") {
      mkdirSync(dirname(path()), { recursive: true });
      writeFileSync(path(), String(input.content));
      return { output: `${path()} に書きました`, isError: false };
    }
    if (tool === "Edit") {
      const { old_string: before, new_string: after, replace_all: all } = input as { old_string: string; new_string: string; replace_all?: boolean };
      const source = readText(path());
      const count = before === "" ? 0 : source.split(before).length - 1;
      if (count === 0) return { output: "old_string が見つかりません", isError: true };
      if (count > 1 && !all) return { output: `old_string が ${count} か所に当たります。1か所に絞るか、replace_all を付けてください`, isError: true };
      writeFileSync(path(), all ? source.split(before).join(after) : source.replace(before, () => after));
      return { output: `${path()} を直しました`, isError: false };
    }
    return { output: `${tool} は動かせません`, isError: true };
  } catch (error) {
    return { output: String(error).slice(0, 500), isError: true };
  }
}
