import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { withReason } from "../shared/reason.ts";
import type { BotPermission, SettingRow, SettingsChange, SettingsView } from "../shared/settings.ts";
import { currentPolicy } from "./claude.ts";
import type { Config } from "./config.ts";
import { settingsBackupDir, settingsDraftPrefix } from "./guard.ts";
import { parseSettings, type Settings } from "./settings.ts";

export const EDITABLE_KEYS = ["maxBots"] as const satisfies readonly (keyof SettingsChange)[];
export const VIEWED_KEYS = ["github", "projectsDir", "cam", "tracker", "bashGuard", "bots", "service"] as const satisfies readonly (keyof Settings)[];

// 画面に理由を出す失敗。文には、設定ファイルの値を入れない。
export class SettingsRefused extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409,
  ) {
    super(message);
  }
}

type Raw = Record<string, unknown>;

const isRecord = (value: unknown): value is Raw => typeof value === "object" && value !== null && !Array.isArray(value);

function parsed(raw: unknown): Settings {
  try {
    return parseSettings(raw);
  } catch (error) {
    throw new SettingsRefused(withReason("設定ファイルの内容が正しくありません", error instanceof Error ? error.message : String(error)), 409);
  }
}

function load(file: string): { text?: string; raw: Raw; settings: Settings } {
  if (!existsSync(file)) return { raw: {}, settings: parsed({}) };
  const text = readFileSync(file, "utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // JSON.parse の文には、ファイルの中身が混ざる。
    throw new SettingsRefused("設定ファイルが JSON として読み込めません", 409);
  }
  const settings = parsed(raw);
  return { text, raw: raw as Raw, settings };
}

const list = (value: unknown): string[] => (value === undefined ? [] : Array.isArray(value) ? value.map(String) : [String(value)]);
const env = (name: string) => (process.env[name] ? name : undefined);

// 値は、設定ファイルに書いたままを出す。parseSettings の出力は ~ や正規表現が置き換わっている。
function rows(raw: Raw): SettingRow[] {
  const at = (key: string): unknown => key.split(".").reduce<unknown>((value, part) => (isRecord(value) ? value[part] : undefined), raw);
  const row = (key: string, applies: SettingRow["applies"], envOverride?: string): SettingRow => ({ key, value: list(at(key)), applies, envOverride });
  return [
    row("github.owner", ["restart"]),
    row("github.commitEmail", ["restart"]),
    row("github.trusted", ["restart"]),
    row("github.ownRepos", ["restart"]),
    row("github.privatePatterns", ["restart"]),
    row("projectsDir", ["restart"]),
    row("cam", ["restart", "install"], env("CAM_HOME")),
    row("tracker.script", ["restart"]),
    row("tracker.aliases", ["restart"]),
    row("tracker.reads", ["restart"]),
    row("bashGuard", ["restart"], env("COS_BASH_GUARD")),
    row("service.label", ["install"]),
    // 引数に鍵やトークンが入り得るので、中身は返さない。
    { key: "service.notify", value: at("service.notify") === undefined ? [] : ["設定済み"], applies: ["next"] },
  ];
}

function bots(config: Config, raw: Raw): BotPermission[] {
  const policy = currentPolicy(config);
  const written = (isRecord(raw.bots) ? raw.bots : {}) as Record<string, { access?: string; notes?: string; scripts?: string[] }>;
  const names = new Set([...policy.agents.filter((agent) => agent.loadable).map((agent) => agent.name), ...Object.keys(written)]);
  return [...names].sort().map((name) => {
    const entry = Object.hasOwn(written, name) ? written[name] : undefined;
    const { access, fenced } = policy.of(name);
    const entrance = policy.agents.some((agent) => agent.name === name && agent.entrance);
    return { name, access, fenced, entrance, configured: entry?.access, scripts: entry?.scripts ?? [], notes: entry?.notes };
  });
}

export function settingsView(config: Config): SettingsView {
  const { raw, settings } = load(config.settingsFile);
  return {
    maxBots: { file: settings.maxBots ?? null, running: config.maxBots ?? null, envOverride: env("COS_MAX_BOTS") !== undefined },
    rows: rows(raw),
    bots: bots(config, raw),
  };
}

function changeOf(body: unknown): SettingsChange {
  const editable: readonly string[] = EDITABLE_KEYS;
  if (!isRecord(body) || Object.keys(body).length === 0) throw new SettingsRefused("変える項目が無い", 400);
  if (!Object.keys(body).every((key) => editable.includes(key))) throw new SettingsRefused(`画面から変えられるのは ${editable.join("、")} だけ`, 400);
  return body as SettingsChange;
}

const backupName = (home: string) => join(settingsBackupDir(home), `config-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);

// 生の JSON の該当キーだけを直す。知らないキーがあるファイルは load が断るので、書き換えない。
export function saveSettings(config: Config, body: unknown): void {
  const change = changeOf(body);
  const { text, raw } = load(config.settingsFile);
  const next: Raw = { ...raw };
  for (const [key, value] of Object.entries(change)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  try {
    parseSettings(next);
  } catch (error) {
    throw new SettingsRefused(withReason("保存できない値です", error instanceof Error ? error.message : String(error)), 400);
  }
  if (JSON.stringify(next) === JSON.stringify(raw)) return;

  // リンクの先を書き換えて、リンクは残す。
  const target = existsSync(config.settingsFile) ? realpathSync(config.settingsFile) : config.settingsFile;
  const mode = text === undefined ? 0o600 : statSync(target).mode & 0o777;
  mkdirSync(dirname(target), { recursive: true });
  mkdirSync(settingsBackupDir(config.home), { recursive: true, mode: 0o700 });
  const write = (path: string, content: string) => {
    writeFileSync(path, content, { mode, flag: "wx" });
    chmodSync(path, mode);
  };
  if (text !== undefined) write(backupName(config.home), text);
  // 返事のたびに読むファイルなので、書きかけを見せない。
  const draft = `${settingsDraftPrefix(config.settingsFile)}${process.pid}-${Date.now()}`;
  write(draft, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(draft, target);
}
