import { tool } from "@anthropic-ai/claude-agent-sdk";
import { YAML } from "bun";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { LOCAL_DIR, parseAgentFile, readAgents } from "./agents.ts";
import type { Config } from "./config.ts";
import { floorOf } from "./floor.ts";
import { readSettings } from "./settings.ts";
import { work } from "./stalls.ts";

const MAX_PER_RUN = 3;
const NAME = /^[a-z][a-z0-9-]{1,40}$/;
const VERSION = /^[0-9a-f]{7,40}$/;
const BAD_NAME = "名前は英小文字で始め、英小文字、数字、ハイフンだけにしてください";
const FIELDS = new Set(["name", "description", "tools", "maxTurns"]);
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

// 手で書いた定義は、tools と maxTurns が無いことがある。直しても無いままにする。
type Definition = Pick<NewBot, "name" | "description" | "instructions"> & Partial<Pick<NewBot, "tools" | "maxTurns">>;
type Outcome = { ok: boolean; text: string };
type Places = Pick<Config, "agentsDir" | "settingsFile">;

export function definitionOf(bot: Definition): string {
  const lines = [`name: ${bot.name}`, `description: ${JSON.stringify(bot.description.trim())}`];
  if (bot.tools) lines.push(`tools: ${[...new Set(bot.tools)].join(", ")}`);
  if (bot.maxTurns !== undefined) lines.push(`maxTurns: ${bot.maxTurns}`);
  return `---\n${lines.join("\n")}\n---\n\n${bot.instructions.trim()}\n`;
}

export function missingHeadings(instructions: string): string[] {
  const sections = instructions.split(/^## /m).slice(1).map((section) => section.split("\n"));
  return ROLE_HEADINGS.filter((heading) => !sections.some(([title, ...body]) => title?.trim() === heading && body.join("").trim() !== ""));
}

function textViolation({ description, instructions }: Definition): string | undefined {
  if (/[\r\n]/.test(description) || description.trim() === "" || description.length > 500) return "説明は1行、500字までです";
  if (instructions.trim() === "" || instructions.length > 8000) return "指示は8000字までです";
  return undefined;
}

function headingViolation(instructions: string): string | undefined {
  const missing = missingHeadings(instructions);
  return missing.length > 0 ? `指示に、中身のある見出しが足りません: ${missing.map((heading) => `## ${heading}`).join("、")}` : undefined;
}

// 定義の name かファイル名が重なる別のファイル。大文字小文字は区別しない。
const sameName = (agentsDir: string, name: string) => readAgents(agentsDir).filter((agent) => agent.name.toLowerCase() === name || agent.file.replace(/^.*\//, "").toLowerCase() === `${name}.md`);

function newBotViolation(bot: NewBot, agentsDir: string): string | undefined {
  if (!NAME.test(bot.name)) return BAD_NAME;
  const text = textViolation(bot) ?? headingViolation(bot.instructions);
  if (text) return text;
  const [same] = sameName(agentsDir, bot.name);
  if (same) return `${bot.name} はすでにあります（${same.file}）。このツールでは上書きできません。追加した bot は edit_bot で直してください。標準の bot は、CoS 自身のリポジトリの PR で直してください`;
  const parsed = parseAgentFile(definitionOf(bot), `${LOCAL_DIR}/${bot.name}.md`);
  return parsed.loadable && parsed.name === bot.name && parsed.extras.length === 0 ? undefined : (parsed.skipReason ?? "定義の形式が違います");
}

// add_bot が作る形の定義だけを読む。ほかの項目（hooks、mcpServers、permissionMode、model など）がある定義は、道具で扱わない。
function readPlain(raw: string, name: string): Definition | string {
  const agent = parseAgentFile(raw, `${LOCAL_DIR}/${name}.md`);
  if (!agent.loadable) return agent.skipReason ?? "定義が読めない";
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)!;
  const meta = YAML.parse(match[1]!) as Record<string, unknown>;
  const extra = Object.keys(meta).filter((key) => !FIELDS.has(key));
  if (extra.length > 0) return `定義に ${extra.join("、")} がある。この道具で扱うのは name、description、tools、maxTurns だけの定義`;
  if (agent.name !== name) return `定義の name（${agent.name}）がファイル名と違う`;
  if (meta.tools !== undefined && !agent.tools?.every((tool) => (TOOLS as readonly string[]).includes(tool))) return `定義の tools に、add_bot で足せない道具がある`;
  if (meta.maxTurns !== undefined && agent.maxTurns === undefined) return "定義の maxTurns が数ではない";
  return { name, description: agent.description, tools: agent.tools as NewBot["tools"] | undefined, maxTurns: agent.maxTurns, instructions: raw.slice(match[0].length).trim() };
}

const isDir = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

// 対象は local/ 直下の <名前>.md という普通のファイル1つだけ。無いときは present が false。
function target(agentsDir: string, name: string): { dir: string; file: string; present: boolean } | string {
  if (!NAME.test(name)) return BAD_NAME;
  const dir = join(agentsDir, LOCAL_DIR);
  if (!isDir(dir)) return `足した bot が無い（${dir} がフォルダではない）`;
  const file = join(dir, `${name}.md`);
  const others = sameName(agentsDir, name).filter((agent) => agent.file !== `${LOCAL_DIR}/${name}.md`);
  if (others.length > 0) return `${name} は、足した bot の local/${name}.md ではない定義と名前が重なる（${others.map((agent) => agent.file).join("、")}）。標準の bot は、この道具で扱わない`;
  const listed = readdirSync(dir).filter((entry) => entry.toLowerCase() === `${name}.md`);
  if (listed.length === 0) return { dir, file, present: false };
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (listed[0] !== `${name}.md` || !stat?.isFile() || stat.nlink !== 1) return `${file} が普通のファイルではない（リンクか、大文字小文字が違う）`;
  return { dir, file, present: true };
}

function localGit(dir: string) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  return (...args: string[]) => work("bot-git", () => Bun.spawnSync(["git", `--git-dir=${join(dir, ".git")}`, `--work-tree=${dir}`, "-c", "user.name=cos", "-c", "user.email=cos@localhost", "-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false", ...args], { cwd: dir, env, stdout: "pipe", stderr: "pipe" }));
}

// その名前の定義を変えた版。新しい順。
function versionsOf(dir: string, name: string): { commit: string; raw: string }[] {
  if (!Bun.which("git") || !existsSync(join(dir, ".git"))) return [];
  const git = localGit(dir);
  const log = git("log", "--format=%H", "--", `${name}.md`);
  if (log.exitCode !== 0) return [];
  return log.stdout.toString().split("\n").filter(Boolean).flatMap((commit) => {
    const shown = git("show", `${commit}:${name}.md`);
    return shown.exitCode === 0 ? [{ commit, raw: shown.stdout.toString() }] : [];
  });
}

// 消した名前を別の道具で足し直すと、fenced の bot の tools を変えられてしまう。版が無いと確かめられたときだけ足す。
function readdViolation(dir: string, name: string): string | undefined {
  const unknown = `${name} は持ち主が設定で fenced にしていて、local/ の手元の git から版を読めないので追加できません`;
  if (!Bun.which("git")) return unknown;
  if (!lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return undefined;
  const git = localGit(dir);
  const log = git("log", "--format=%H", "--", `${name}.md`);
  if (log.exitCode !== 0) return unknown;
  return log.stdout.length > 0 ? `${name} は持ち主が設定で fenced にしていて、前の版があります。restore_bot で戻してください` : undefined;
}

// いまの中身が版に残っていると確かめる。残せないときは、直さず消さない。
function kept(agentsDir: string, dir: string, name: string, raw: string): string | undefined {
  if (recordLocal(agentsDir, "手で変えた分") === "no-git") return undefined;
  const git = localGit(dir);
  const shown = git("show", `HEAD:${name}.md`);
  return shown.exitCode === 0 && shown.stdout.toString() === raw ? git("rev-parse", "--short=12", "HEAD").stdout.toString().trim() : undefined;
}

const NOT_KEPT = "いまの版を local/ の手元の git に残せないので、何も変えていない（git が無いか、そのファイルが git に入らない）";

// 持ち主が設定で fenced にした bot は、定義の tools がそのまま効く。
const fenced = (settingsFile: string, name: string) => {
  const { bots } = readSettings(settingsFile);
  return Object.hasOwn(bots, name) && bots[name]!.access === "fenced";
};
const sameTools = (a: Definition, b: Definition) => JSON.stringify(a.tools && [...new Set(a.tools)].sort()) === JSON.stringify(b.tools && [...new Set(b.tools)].sort());
const FENCED = "この bot は持ち主が設定で fenced にしているので、tools は変えられない";

// 同じフォルダの一時ファイルから置き換える。いまのファイルに上書きしない。
function replace(file: string, text: string): void {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temporary, text, { flag: "wx" });
  renameSync(temporary, file);
}

export type Changes = { name: string } & Partial<Omit<NewBot, "name">>;

export function editBot({ name, ...changes }: Changes, { agentsDir, settingsFile }: Places): Outcome {
  const no = (reason: string) => ({ ok: false, text: `直していない。${reason}` });
  const found = target(agentsDir, name);
  if (typeof found === "string") return no(found);
  if (!found.present) return no(`${name} という足した bot は無い`);
  const raw = readFileSync(found.file, "utf8");
  const now = readPlain(raw, name);
  if (typeof now === "string") return no(now);
  const next: Definition = { ...now, ...Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)) };
  const reason =
    textViolation(next) ??
    (changes.instructions !== undefined ? headingViolation(next.instructions) : undefined) ??
    (fenced(settingsFile, name) && !sameTools(now, next) ? FENCED : undefined);
  if (reason) return no(reason);
  const text = definitionOf(next);
  const checked = readPlain(text, name);
  if (typeof checked === "string") return no(checked);
  if (text === raw) return no("変わる所が無い");
  const version = kept(agentsDir, found.dir, name, raw);
  if (!version) return no(NOT_KEPT);
  replace(found.file, text);
  const recorded = recordLocal(agentsDir, `${name} を直す`);
  return { ok: true, text: `直した: ${found.file}。次に立てる ${name} から効く。直す前の版は ${version}。戻すのは restore_bot（name=${name}、version=${version}）。${recorded === "recorded" ? "" : "直した後の版は記録できていない。"}` };
}

export function removeBot(name: string, { agentsDir }: Pick<Config, "agentsDir">, running: (name: string) => boolean): Outcome {
  const no = (reason: string) => ({ ok: false, text: `消していない。${reason}` });
  const found = target(agentsDir, name);
  if (typeof found === "string") return no(found);
  if (!found.present) return no(`${name} という足した bot は無い`);
  const raw = readFileSync(found.file, "utf8");
  const now = readPlain(raw, name);
  if (typeof now === "string") return no(now);
  if (running(name)) return no(`${name} は動いている。終わるか止まってから消す`);
  const version = kept(agentsDir, found.dir, name, raw);
  if (!version) return no(NOT_KEPT);
  unlinkSync(found.file);
  recordLocal(agentsDir, `${name} を消す`);
  return { ok: true, text: `消した: ${found.file}。消す前の版は ${version}。戻すのは restore_bot（name=${name}）。記憶のフォルダは消していない` };
}

export function restoreBot(name: string, version: string | undefined, { agentsDir, settingsFile }: Places): Outcome {
  const no = (reason: string) => ({ ok: false, text: `戻していない。${reason}` });
  const found = target(agentsDir, name);
  if (typeof found === "string") return no(found);
  if (version !== undefined && !VERSION.test(version)) return no("version は版の ID（16進の7字以上）");
  const current = found.present ? readFileSync(found.file, "utf8") : undefined;
  const now = current === undefined ? undefined : readPlain(current, name);
  if (typeof now === "string") return no(now);
  if (current !== undefined && !kept(agentsDir, found.dir, name, current)) return no(NOT_KEPT);
  const versions = versionsOf(found.dir, name);
  const raw = version === undefined ? versions.find((entry) => entry.raw !== current)?.raw : atCommit(found.dir, name, version);
  if (raw === undefined) return no(`${name} の戻せる版が無い`);
  if (raw === current) return no("いまと同じ版");
  const next = readPlain(raw, name);
  if (typeof next === "string") return no(`その版は、この道具で戻せる形ではない。${next}`);
  const reference = now ?? readPlain(versions[0]?.raw ?? raw, name);
  if (fenced(settingsFile, name) && (typeof reference === "string" || !sameTools(reference, next))) return no(FENCED);
  replace(found.file, raw);
  recordLocal(agentsDir, `${name} を戻す`);
  return { ok: true, text: `戻した: ${found.file}。次に立てる ${name} から効く` };
}

function atCommit(dir: string, name: string, version: string): string | undefined {
  if (!Bun.which("git") || !existsSync(join(dir, ".git"))) return undefined;
  const git = localGit(dir);
  if (git("merge-base", "--is-ancestor", version, "HEAD").exitCode !== 0) return undefined;
  const shown = git("show", `${version}:${name}.md`);
  return shown.exitCode === 0 ? shown.stdout.toString() : undefined;
}

// local/ の履歴を、remote の無い手元の git に残す。--git-dir で指さないと、外側の CoS の repo に入る。
export function recordLocal(agentsDir: string, message: string): "recorded" | "unchanged" | "no-git" {
  const dir = join(agentsDir, LOCAL_DIR);
  if (!existsSync(dir)) return "unchanged";
  if (!Bun.which("git")) return "no-git";
  const git = localGit(dir);
  if (!existsSync(join(dir, ".git")) && git("init", "-q", "-b", "main").exitCode !== 0) return "no-git";
  if (git("status", "--porcelain").stdout.toString() === "") return "unchanged";
  return git("add", "-A").exitCode === 0 && git("commit", "-q", "-m", message).exitCode === 0 ? "recorded" : "no-git";
}

export function addBot(bot: NewBot, config: Pick<Config, "agentsDir" | "settingsFile">): { ok: boolean; text: string } {
  const reason =
    newBotViolation(bot, config.agentsDir) ??
    (fenced(config.settingsFile, bot.name) ? readdViolation(join(config.agentsDir, LOCAL_DIR), bot.name) : undefined);
  if (reason) return { ok: false, text: `追加しませんでした。${reason}` };
  const dir = join(config.agentsDir, LOCAL_DIR);
  mkdirSync(dir, { recursive: true });
  if (lstatSync(dir).isSymbolicLink()) return { ok: false, text: `追加しませんでした。${dir} がリンクになっています` };
  recordLocal(config.agentsDir, "手で変えた分");
  const file = join(dir, `${bot.name}.md`);
  writeFileSync(file, definitionOf(bot), { flag: "wx" });
  const kept = recordLocal(config.agentsDir, `${bot.name} を足す`);
  return { ok: true, text: `追加しました: ${file}。start_bot ですぐ起動して試せます。直すには edit_bot、消すには remove_bot を使い、定義のファイルには直接書かないでください。Claude Code でできることはすべてできます。設定を書き足す必要はありません。${kept === "no-git" ? "git が無いので履歴は残していません。" : ""}` };
}

const answer = ({ ok, text }: Outcome) => ({ content: [{ type: "text" as const, text }], isError: !ok });

const runningIn = (config: Config) => (name: string) =>
  [...floorOf(config).members].some((members) => members.all.some(({ record, life }) => record.bot === name && (life !== undefined || record.paused !== undefined || members.unstarted.has(record.id))));

export function botMakerTools(config: Config) {
  let added = 0;
  const name = z.string().describe("足した bot の名前");
  return [
    tool("add_bot", "新しい bot の定義を足す。足した bot は start_bot ですぐ立てられる。既にある bot の上書きはできない", shape, async (bot) => {
      const result = added >= MAX_PER_RUN ? { ok: false, text: `追加しませんでした。1回の実行で追加できるのは${MAX_PER_RUN}体までです` } : addBot(bot, config);
      if (result.ok) added++;
      return answer(result);
    }),
    tool(
      "edit_bot",
      "足した bot（local/）の定義を直す。渡した項目だけが置き換わり、直す前の版は残る。標準の bot は直せない",
      { name, description: shape.description.optional(), tools: shape.tools.optional(), maxTurns: shape.maxTurns.optional(), instructions: shape.instructions.optional() },
      async (changes) => answer(editBot(changes, config)),
    ),
    tool("remove_bot", "足した bot（local/）を消す。持ち主が画面の「許可待ち」で押すまで動かない。消す前の版は残る。持ち主が消してと頼んだときだけ使う", { name }, async (input) => answer(removeBot(input.name, config, runningIn(config)))),
    tool("restore_bot", "直した、消した足した bot の定義を、前の版に戻す。version を省くと、いまと違う直近の版", { name, version: z.string().optional().describe("edit_bot などが返した版の ID") }, async (input) => answer(restoreBot(input.name, input.version, config))),
  ];
}
