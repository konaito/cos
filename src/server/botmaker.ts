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
  tools: z.array(z.enum(TOOLS)).min(1).describe("仕事に使う道具。持ち主が設定で狭めたときだけ効く"),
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
  if (!NAME.test(bot.name)) return "名前は英小文字で始め、英小文字、数字、ハイフンだけにする";
  if (/[\r\n]/.test(bot.description) || bot.description.trim() === "" || bot.description.length > 500) return "説明は1行、500字まで";
  if (bot.instructions.trim() === "" || bot.instructions.length > 8000) return "指示は8000字まで";
  const missing = missingHeadings(bot.instructions);
  if (missing.length > 0) return `指示に、中身のある見出しが足りない: ${missing.map((heading) => `## ${heading}`).join("、")}`;
  const same = readAgents(agentsDir).find((agent) => agent.name.toLowerCase() === bot.name || agent.file.replace(/^.*\//, "").toLowerCase() === `${bot.name}.md`);
  if (same) return `${bot.name} は既にある（${same.file}）。この道では、上書きも削除もできない。直すのは、標準の bot なら CoS 自身のリポジトリの PR、足した bot の定義は、動いている CoS が使う定義なので、どの bot も書き換えない`;
  const parsed = parseAgentFile(definitionOf(bot), `${LOCAL_DIR}/${bot.name}.md`);
  return parsed.loadable && parsed.name === bot.name && parsed.extras.length === 0 ? undefined : (parsed.skipReason ?? "定義の形が違う");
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
  if (reason) return { ok: false, text: `足していない。${reason}` };
  const dir = join(config.agentsDir, LOCAL_DIR);
  mkdirSync(dir, { recursive: true });
  if (lstatSync(dir).isSymbolicLink()) return { ok: false, text: `足していない。${dir} がリンクになっている` };
  recordLocal(config.agentsDir, "手で変えた分");
  const file = join(dir, `${bot.name}.md`);
  writeFileSync(file, definitionOf(bot), { flag: "wx" });
  const kept = recordLocal(config.agentsDir, `${bot.name} を足す`);
  return { ok: true, text: `足した: ${file}。start_bot ですぐ立てて試せる。定義は、動いている CoS が使うので、bot は書き換えないし消さない。Claude Code でできることは全部できる。持ち主が狭めるときは、${config.settingsFile} の bots.${bot.name}.access に "read" か "none" と書く。${kept === "no-git" ? "git が無いので履歴は残していない。" : ""}` };
}

export function addBotTool(config: Config) {
  let added = 0;
  return tool("add_bot", "新しい bot の定義を足す。足した bot は start_bot ですぐ立てられる。既にある bot の上書きと削除はできない", shape, async (bot) => {
    const result = added >= MAX_PER_RUN ? { ok: false, text: `足していない。1回の番で足せるのは${MAX_PER_RUN}体まで` } : addBot(bot, config);
    if (result.ok) added++;
    return { content: [{ type: "text" as const, text: result.text }], isError: !result.ok };
  });
}
