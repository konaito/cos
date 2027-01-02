export const SUGGEST_PATH = "/api/launcher/suggest";
// 打った文は載せない。判定のプロセスを先に起こす合図と、閉じる合図だけを送る。
export const STANDBY_PATH = "/api/launcher/standby";
// 候補にするのは、新しい順にこの数の会話。
export const THREAD_LIMIT = 20;
export const SUGGEST_INPUT_LIMIT = 1_000;
export const SUGGEST_MIN_LENGTH = 4;

export type SuggestRequest = { text: string };
export type StandbyRequest = { on: boolean };
// best は、入力の続き先だと言える会話。near は、近いが続き先とまでは言えない会話。
export type SuggestResponse = { status: "ok"; best?: string; near: string[] } | { status: "unavailable" };

export const WARM_PATH = "/api/launcher/warm";
// 入力の文は受け取らない。drop は、送らずに閉じたとき。
export type WarmRequest = { drop?: boolean };
