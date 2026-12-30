import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";

const path = z.string().min(1).transform((value) => resolve(value.replace(/^~(?=$|\/)/, homedir())));
const login = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]*(\[bot\])?$/, "GitHub のログイン名で書いてください");
const repo = z.string().regex(/^[\w-]+\/[\w.-]+$/, "<持ち主>/<名前> で書いてください");
const pattern = z.string().min(1).transform((value, context) => {
  try {
    return new RegExp(value, "i");
  } catch {
    context.addIssue({ code: "custom", message: "正規表現の書き方が違います" });
    return z.NEVER;
  }
});
const BOT_RANGE = "同時に動く bot の数は2〜64の整数で入れてください";

const japanese: z.core.$ZodErrorMap = (issue) => {
  switch (issue.code) {
    case "invalid_type":
      return "値の型が違います";
    case "unrecognized_keys":
      return `知らないキーがあります（${issue.keys.join("、")}）`;
    case "invalid_value":
      return `指定できる値は ${issue.values.join("、")} です`;
    case "invalid_format":
      return "書き方が違います";
    case "too_small":
      if (issue.origin === "string") return "空にはできません";
      return `${issue.minimum}件以上にしてください`;
    default:
      return "値が正しくありません";
  }
};

const schema = z.strictObject({
  github: z
    .strictObject({
      owner: login.optional(),
      commitEmail: z.string().regex(/@users\.noreply\.github\.com$/, "GitHub の noreply のメールアドレスで書いてください").optional(),
      trusted: z.array(login).default([]),
      ownRepos: z.array(repo).default([]),
      privatePatterns: z.array(pattern).default([]),
    })
    .default({ trusted: [], ownRepos: [], privatePatterns: [] }),
  projectsDir: path.optional(),
  cam: path.optional(),
  tracker: z
    .strictObject({
      script: path,
      aliases: z.array(z.string().regex(/^[\w-]+\.ts$/)).default([]),
      reads: z.array(z.string().regex(/^[a-z]+$/)).default([]),
    })
    .optional(),
  // 同時に動く bot の数。Claude Code 自身の上限（64）を超えると、待たずに断られる。
  maxBots: z.int(BOT_RANGE).min(2, BOT_RANGE).max(64, BOT_RANGE).optional(),
  bashGuard: path.optional(),
  bots: z
    .record(
      z.string(),
      z.strictObject({
        // 効くのは fenced だけ。ほかの値は、前の版の設定ファイルに残っていても読めるようにしてある。
        access: z.enum(["none", "read", "write", "fenced"]).optional(),
        notes: z.string().optional(),
        scripts: z.array(path).default([]),
        // もう使わない。
        agy: z.unknown().optional(),
      }),
    )
    .default({}),
  service: z
    .strictObject({
      label: z.string().regex(/^[a-z0-9.-]+$/).optional(),
      notify: z.array(z.string()).min(1).optional(),
      // ここから下は、もう使わない。前の版の設定ファイルに残っていても、読めるようにしてある。
      drainAfterMinutes: z.unknown().optional(),
      siteOrigin: z.unknown().optional(),
      apiHost: z.unknown().optional(),
      accessTeam: z.unknown().optional(),
      apiAccessAud: z.unknown().optional(),
      tunnelId: z.unknown().optional(),
    })
    .default({}),
});

export const SETTING_KEYS = Object.keys(schema.shape);

export type Settings = z.output<typeof schema>;
export type BotSettings = Settings["bots"][string];
export type Tracker = NonNullable<Settings["tracker"]>;

export function parseSettings(raw: unknown): Settings {
  const parsed = schema.safeParse(raw, { error: japanese });
  if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => `${issue.path.join(".") || "全体"}: ${issue.message}`).join("、"));
  return parsed.data;
}

export function cosHome(): string {
  return process.env.COS_HOME ?? join(homedir(), ".cos");
}

export function settingsPath(home = cosHome()): string {
  return process.env.COS_CONFIG || join(home, "config.json");
}

export function readSettings(file = settingsPath()): Settings {
  if (!existsSync(file)) return parseSettings({});
  try {
    return parseSettings(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    throw new Error(`設定 ${file} が読み込めません（${error instanceof Error ? error.message : String(error)}）`);
  }
}
