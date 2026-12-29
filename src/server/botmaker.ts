import { tool } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { requiredAccess } from "./access.ts";
import { LOCAL_DIR, parseAgentFile, readAgents } from "./agents.ts";
import type { Config } from "./config.ts";
import { recordGrant, seedOnce, type AddedBot } from "./grants.ts";
import { readSettings } from "./settings.ts";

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

function newBotViolation(bot: NewBot, agentsDir: string): string | undefined {
  if (!NAME.test(bot.name)) return "名前は英小文字で始め、英小文字、数字、ハイフンだけにする";
  if (/[\r\n]/.test(bot.description) || bot.description.trim() === "" || bot.description.length > 500) return "説明は1行、500字まで";
  if (bot.instructions.trim() === "" || bot.instructions.length > 8000) return "指示は8000字まで";
  const same = readAgents(agentsDir).find((agent) => agent.name.toLowerCase() === bot.name || agent.file.replace(/^.*\//, "").toLowerCase() === `${bot.name}.md`);
  if (same) return `${bot.name} は既にある（${same.file}）。この道では、上書きも削除もできない。直すのは持ち主がファイルでする`;
  const parsed = parseAgentFile(definitionOf(bot), `${LOCAL_DIR}/${bot.name}.md`);
  return parsed.loadable && parsed.name === bot.name && parsed.extras.length === 0 ? undefined : (parsed.skipReason ?? "定義の形が違う");
}

// --git-dir で指さないと、外側の CoS の repo に入る。
function localGit(dir: string) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  return (...args: string[]) => Bun.spawnSync(["git", `--git-dir=${join(dir, ".git")}`, `--work-tree=${dir}`, "-c", "user.name=cos", "-c", "user.email=cos@localhost", "-c", "core.hooksPath=/dev/null", ...args], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
}

const addedMessage = (name: string) => `${name} を足す`;

// local/ の履歴を、remote の無い手元の git に残す。
export function recordLocal(agentsDir: string, message: string): "recorded" | "unchanged" | "no-git" {
  const dir = join(agentsDir, LOCAL_DIR);
  if (!existsSync(dir)) return "unchanged";
  if (!Bun.which("git")) return "no-git";
  const git = localGit(dir);
  if (!existsSync(join(dir, ".git")) && git("init", "-q", "-b", "main").exitCode !== 0) return "no-git";
  if (git("status", "--porcelain").stdout.toString() === "") return "unchanged";
  return git("add", "-A").exitCode === 0 && git("commit", "-q", "-m", message).exitCode === 0 ? "recorded" : "no-git";
}

// add_bot が書いたままの定義なら、その道具と要る権限。
function addedBy(raw: string, name: string): AddedBot | undefined {
  const parsed = parseAgentFile(raw, `${LOCAL_DIR}/${name}.md`);
  const { loadable, tools, extras, memory } = parsed;
  if (!loadable || parsed.name !== name || extras.length > 0 || memory !== undefined || parsed.declaredAccess !== undefined) return undefined;
  if (tools === undefined || !tools.every((each) => (TOOLS as readonly string[]).includes(each))) return undefined;
  return { tools, access: requiredAccess(parsed) };
}

// 控えができる前に add_bot で足した bot を、local/ の履歴から拾う。数えるのは「<名前> を足す」がその定義だけを新しく置いたコミットで、
// その後に消されていないもの。手で置いた定義は「手で変えた分」に入るので、拾わない。
function addedBefore(agentsDir: string): Record<string, AddedBot> | undefined {
  const dir = join(agentsDir, LOCAL_DIR);
  if (!existsSync(join(dir, ".git"))) return {};
  if (!Bun.which("git")) return undefined;
  const git = localGit(dir);
  const log = git("-c", "core.quotePath=false", "log", "--reverse", "--no-renames", "--name-status", "--format=%x00%H%x09%s");
  if (log.exitCode !== 0) return undefined;
  const commits = new Map<string, string>();
  for (const entry of log.stdout.toString().split("\0").filter(Boolean)) {
    const [head = "", ...changes] = entry.split("\n").filter(Boolean);
    const [hash = "", message = ""] = head.split("\t");
    for (const change of changes) if (change.startsWith("D\t")) commits.delete(change.slice(2).replace(/\.md$/, ""));
    const [only = ""] = changes;
    const name = only.slice(2).replace(/\.md$/, "");
    if (changes.length === 1 && only === `A\t${name}.md` && NAME.test(name) && message === addedMessage(name)) commits.set(name, hash);
  }
  return Object.fromEntries(
    [...commits].flatMap(([name, hash]) => {
      if (!existsSync(join(dir, `${name}.md`))) return [];
      const shown = git("show", `${hash}:${name}.md`);
      const added = shown.exitCode === 0 ? addedBy(shown.stdout.toString(), name) : undefined;
      return added ? [[name, added]] : [];
    }),
  );
}

export function seedGrants({ home, agentsDir }: Pick<Config, "home" | "agentsDir">): void {
  seedOnce(home, () => addedBefore(agentsDir));
}

function keepGrant(home: string, name: string, added: AddedBot): boolean {
  try {
    recordGrant(home, name, added);
    return true;
  } catch (error) {
    console.error(`足した bot の許可を控えられない: ${String(error)}`);
    return false;
  }
}

function permissionText(bot: NewBot, { access }: AddedBot, kept: boolean, settingsFile: string): string {
  const key = `${settingsFile} の bots.${bot.name}.access`;
  const set = settingsFile === "" ? undefined : readSettings(settingsFile).bots[bot.name]?.access;
  if (set !== undefined) return `権限は、先に ${key} に書いてある "${set}" になる。`;
  if (access === "none") return "権限は読むだけ。";
  if (!kept) return `許可を控えられなかったので、いまは立てられない。使うには、持ち主が ${key} に "${access}" と書く。このことを持ち主に必ず伝える。`;
  const reach = bot.tools.includes("Bash") ? "Bash を持つので、この Mac で持ち主のユーザーとしてコマンドを動かせる（共通の柵は掛かる）。" : "";
  return `定義の道具（${bot.tools.join("、")}）は、設定を書かなくてもそのまま使える。${reach}狭めるには ${key} に "read" か "none" と書く。このことを持ち主に必ず伝える。`;
}

export function addBot(bot: NewBot, config: Pick<Config, "home" | "agentsDir" | "settingsFile">): { ok: boolean; text: string } {
  const reason = newBotViolation(bot, config.agentsDir);
  if (reason) return { ok: false, text: `足していない。${reason}` };
  const dir = join(config.agentsDir, LOCAL_DIR);
  mkdirSync(dir, { recursive: true });
  if (lstatSync(dir).isSymbolicLink()) return { ok: false, text: `足していない。${dir} がリンクになっている` };
  recordLocal(config.agentsDir, "手で変えた分");
  seedGrants(config);
  const file = join(dir, `${bot.name}.md`);
  writeFileSync(file, definitionOf(bot), { flag: "wx" });
  const recorded = recordLocal(config.agentsDir, addedMessage(bot.name));
  const added = addedBy(definitionOf(bot), bot.name)!;
  const permission = permissionText(bot, added, keepGrant(config.home, bot.name, added), config.settingsFile);
  return { ok: true, text: `足した: ${file}。次の1通から呼べる（この1通では呼べない）。${permission}${recorded === "no-git" ? "git が無いので履歴は残していない。" : ""}` };
}

export function addBotTool(config: Config, asked: () => boolean) {
  let added = 0;
  return tool("add_bot", "新しい bot の定義を足す。持ち主が、この1通で bot を作るよう頼んだときだけ使える。既にある bot の上書きと削除はできない", shape, async (bot) => {
    const result = !asked()
      ? { ok: false, text: "足していない。持ち主がこの1通で bot を作るよう頼んだと、サーバーが確かめられない。案を見せて「作って」と言ってもらう" }
      : added >= MAX_PER_RUN
        ? { ok: false, text: `足していない。1通で足せるのは${MAX_PER_RUN}体まで` }
        : addBot(bot, config);
    if (result.ok) added++;
    return { content: [{ type: "text" as const, text: result.text }], isError: !result.ok };
  });
}
