import type { BotAccess } from "./protocol.ts";

export const SETTINGS_PATH = "/api/settings";
export const MAX_BOTS_RANGE = { min: 2, max: 64 };

// 画面から変えられるのは、ここにある項目だけ。権限を広げる項目は足さない。
export type SettingsChange = { maxBots?: number | null };

// 変えた値が効く時。next は次の返事、restart はサーバーの立て直し、install は常駐の入れ直し。
export type Applies = "next" | "restart" | "install";

export type SettingRow = {
  key: string;
  value: string[];
  applies: Applies[];
  envOverride?: string;
};

export type BotPermission = {
  name: string;
  access: BotAccess;
  fenced: boolean;
  entrance: boolean;
  configured?: string;
  scripts: string[];
  notes?: string;
};

export type SettingsView = {
  maxBots: { file: number | null; running: number | null; envOverride: boolean };
  rows: SettingRow[];
  bots: BotPermission[];
};
