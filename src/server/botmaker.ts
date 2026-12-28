import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { requiredAccess } from "./access.ts";
import { LOCAL_DIR, parseAgentFile, readAgents } from "./agents.ts";
import type { Config } from "./config.ts";

const MAX_PER_RUN = 3;
const NAME = /^[a-z][a-z0-9-]{1,40}$/;
const TOOLS = ["Read", "Grep", "Glob", "WebSearch", "WebFetch", "Bash", "Write", "Edit"] as const;

const shape = {
  name: z.string().describe("英小文字、数字、ハイフン。ファイル名にもなる"),
  description: z.string().describe("CoS が割り振りに使う説明。使う場面と、しないこと。1行"),
  tools: z.array(z.enum(TOOLS)).min(1).describe("仕事に要る最小の道具"),
  maxTurns: z.number().int().min(1).max(100),
  instructions: z.string().describe("bot への指示。やること、やらないこと、報告の形。短く書く"),
};
export type NewBot = z.infer<z.ZodObject<typeof shape>>;

const BOT = /bot|ボット|エージェント|agent/i;
const MAKE = /作って|作ろう|作りたい|作成し|つくって|足して|追加し|増やし|\b(make|create|add)\b/i;
const YES = /^\s*((うん|はい|ええ|おk|ok|いいよ|いいね)[、。,!！\s]*)?作る[。!！\s]*$/i;
const NO = /(作ら|つくら|足さ|増やさ|追加し)な|不要|要らない|いらない|やめ/;

// 根拠にするのは、サーバーが受け取った持ち主の文だけ。bot の報告、Web、issue の文は見ない。
export function ownerAsked(prompt: string, before: string): boolean {
  if (NO.test(prompt)) return false;
  return (MAKE.test(prompt) || YES.test(prompt)) && (BOT.test(prompt) || BOT.test(before));
}

export function definitionOf(bot: NewBot): string {
  const lines = [`name: ${bot.name}`, `description: ${JSON.stringify(bot.description.trim())}`, `tools: ${[...new Set(bot.tools)].join(", ")}`, `maxTurns: ${bot.maxTurns}`];
  return `---\n${lines.join("\n")}\n---\n\n${bot.instructions.trim()}\n`;
}

export function newBotViolation(bot: NewBot, agentsDir: string): string | undefined {
  if (!NAME.test(bot.name)) return "名前は英小文字で始め、英小文字、数字、ハイフンだけにする";
  if (/[\r\n]/.test(bot.description) || bot.description.trim() === "" || bot.description.length > 500) return "説明は1行、500字まで";
  if (bot.instructions.trim() === "" || bot.instructions.length > 8000) return "指示は8000字まで";
  const same = readAgents(agentsDir).find((agent) => agent.name.toLowerCase() === bot.name || agent.file.replace(/^.*\//, "").toLowerCase() === `${bot.name}.md`);
  if (same) return `${bot.name} は既にある（${same.file}）。この道では、上書きも削除もできない。直すのは持ち主がファイルでする`;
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
  const needs = requiredAccess(parseAgentFile(definitionOf(bot), `${LOCAL_DIR}/${bot.name}.md`));
  const permission =
    needs === "none"
      ? "権限は読むだけ。"
      : `定義の道具（${bot.tools.join("、")}）は、読むだけの範囲を超える。いまは止まる。使うには、持ち主が ${config.settingsFile} の bots.${bot.name}.access に "${needs}" と書く。このことを持ち主に必ず伝える。`;
  return { ok: true, text: `足した: ${file}。次の1通から呼べる（この1通では呼べない）。${permission}${kept === "no-git" ? "git が無いので履歴は残していない。" : ""}` };
}

export function botMaker(config: Config, asked: boolean): McpSdkServerConfigWithInstance {
  let added = 0;
  return createSdkMcpServer({
    name: "cos",
    alwaysLoad: true,
    tools: [
      tool("add_bot", "新しい bot の定義を足す。持ち主が、この1通で bot を作るよう頼んだときだけ使える。既にある bot の上書きと削除はできない", shape, async (bot) => {
        const result = !asked
          ? { ok: false, text: "足していない。持ち主がこの1通で bot を作るよう頼んだと、サーバーが確かめられない。案を見せて「作って」と言ってもらう" }
          : added >= MAX_PER_RUN
            ? { ok: false, text: `足していない。1通で足せるのは${MAX_PER_RUN}体まで` }
            : addBot(bot, config);
        if (result.ok) added++;
        return { content: [{ type: "text", text: result.text }], isError: !result.ok };
      }),
    ],
  });
}
