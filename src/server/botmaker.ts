import { tool } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { LOCAL_DIR, parseAgentFile, readAgents } from "./agents.ts";
import type { Config } from "./config.ts";

const MAX_PER_RUN = 3;
const NAME = /^[a-z][a-z0-9-]{1,40}$/;
// どの bot の指示にも要る見出し。役割の無い定義は足さない。
export const ROLE_HEADINGS = ["役割", "やること", "やらないこと", "止まる条件"] as const;
const TOOLS = ["Read", "Grep", "Glob", "WebSearch", "WebFetch", "Bash", "Write", "Edit"] as const;

const shape = {
  name: z.string().describe("英小文字、数字、ハイフン。ファイル名にもなる"),
  description: z.string().describe("CoS が割り振りに使う説明。使う場面と、しないこと。1行"),
  tools: z.array(z.enum(TOOLS)).min(1).describe("仕事に使う道具。定義に書くが、bot が使える道具は絞らない"),
  maxTurns: z.number().int().min(1).max(100),
  instructions: z.string().describe(`bot への指示。${ROLE_HEADINGS.map((heading) => `## ${heading}`).join("、")} の見出しを1つずつ置き、それぞれの下に中身を書く。要るなら進め方と報告の形を足す。短く書く`),
};
export type NewBot = z.infer<z.ZodObject<typeof shape>>;

export function definitionOf(bot: NewBot): string {
  const lines = [`name: ${bot.name}`, `description: ${JSON.stringify(bot.description.trim())}`, `tools: ${[...new Set(bot.tools)].join(", ")}`, `maxTurns: ${bot.maxTurns}`];
  return `---\n${lines.join("\n")}\n---\n\n${bot.instructions.trim()}\n`;
}

export function missingHeadings(instructions: string): string[] {
  const sections = instructions.split(/^## /m).slice(1).map((section) => section.split("\n"));
  return ROLE_HEADINGS.filter((heading) => !sections.some(([title, ...body]) => title?.trim() === heading && body.join("").trim() !== ""));
}

function newBotViolation(bot: NewBot, agentsDir: string): string | undefined {
  if (!NAME.test(bot.name)) return "名前は英小文字で始め、英小文字、数字、ハイフンだけにしてください";
  if (/[\r\n]/.test(bot.description) || bot.description.trim() === "" || bot.description.length > 500) return "説明は1行、500字までです";
  if (bot.instructions.trim() === "" || bot.instructions.length > 8000) return "指示は8000字までです";
  const missing = missingHeadings(bot.instructions);
  if (missing.length > 0) return `指示に、中身のある見出しが足りません: ${missing.map((heading) => `## ${heading}`).join("、")}`;
  const same = readAgents(agentsDir).find((agent) => agent.name.toLowerCase() === bot.name || agent.file.replace(/^.*\//, "").toLowerCase() === `${bot.name}.md`);
  if (same) return `${bot.name} はすでにあります（${same.file}）。このツールでは、上書きも削除もできません。標準の bot は、CoS 自身のリポジトリの PR で直してください。追加した bot の定義は実行中の CoS が使うため、どの bot も書き換えられません`;
  const parsed = parseAgentFile(definitionOf(bot), `${LOCAL_DIR}/${bot.name}.md`);
  return parsed.loadable && parsed.name === bot.name && parsed.extras.length === 0 ? undefined : (parsed.skipReason ?? "定義の形式が違います");
}

// local/ の履歴を、remote の無い手元の git に残す。--git-dir で指さないと、外側の CoS の repo に入る。
export function recordLocal(agentsDir: string, message: string): "recorded" | "unchanged" | "no-git" {
  const dir = join(agentsDir, LOCAL_DIR);
  if (!existsSync(dir)) return "unchanged";
  if (!Bun.which("git")) return "no-git";
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => Bun.spawnSync(["git", `--git-dir=${join(dir, ".git")}`, `--work-tree=${dir}`, "-c", "user.name=cos", "-c", "user.email=cos@localhost", "-c", "core.hooksPath=/dev/null", ...args], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
  if (!existsSync(join(dir, ".git")) && git("init", "-q", "-b", "main").exitCode !== 0) return "no-git";
  if (git("status", "--porcelain").stdout.toString() === "") return "unchanged";
  return git("add", "-A").exitCode === 0 && git("commit", "-q", "-m", message).exitCode === 0 ? "recorded" : "no-git";
}

export function addBot(bot: NewBot, config: Pick<Config, "agentsDir" | "settingsFile">): { ok: boolean; text: string } {
  const reason = newBotViolation(bot, config.agentsDir);
  if (reason) return { ok: false, text: `追加しませんでした。${reason}` };
  const dir = join(config.agentsDir, LOCAL_DIR);
  mkdirSync(dir, { recursive: true });
  if (lstatSync(dir).isSymbolicLink()) return { ok: false, text: `追加しませんでした。${dir} がリンクになっています` };
  recordLocal(config.agentsDir, "手で変えた分");
  const file = join(dir, `${bot.name}.md`);
  writeFileSync(file, definitionOf(bot), { flag: "wx" });
  const kept = recordLocal(config.agentsDir, `${bot.name} を足す`);
  return { ok: true, text: `追加しました: ${file}。start_bot ですぐ起動して試せます。定義は実行中の CoS が使うため、bot は書き換えも削除もできません。Claude Code でできることはすべてできます。設定を書き足す必要はありません。${kept === "no-git" ? "git が無いので履歴は残していません。" : ""}` };
}

export function addBotTool(config: Config) {
  let added = 0;
  return tool("add_bot", "新しい bot の定義を足す。足した bot は start_bot ですぐ立てられる。既にある bot の上書きと削除はできない", shape, async (bot) => {
    const result = added >= MAX_PER_RUN ? { ok: false, text: `追加しませんでした。1回の実行で追加できるのは${MAX_PER_RUN}体までです` } : addBot(bot, config);
    if (result.ok) added++;
    return { content: [{ type: "text" as const, text: result.text }], isError: !result.ok };
  });
}
