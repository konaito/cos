import { Approvals, approvalsDir } from "./approvals.ts";
import { AwakeClock } from "./awake.ts";
import { BotRuns } from "./botruns.ts";
import type { ClaimBoard } from "./claims.ts";
import type { ProviderTrouble } from "../shared/protocol.ts";
import type { Config } from "./config.ts";
import { Gate } from "./gate.ts";
import type { Members } from "./members.ts";
import { Permits } from "./permits.ts";
import { ClaudeProcesses } from "./processes.ts";
import { Slots } from "./slots.ts";

// 会話をまたいで1つだけ持つ物。同じ置き場のサーバーの中で共有する。
export type Floor = {
  slots: Slots;
  runs: BotRuns;
  board: ClaimBoard;
  // 控えを捨てられなかったことを次の返事でも覚えておくため、同じ置き場には同じ実体を使う。
  approvals: Approvals;
  processes: ClaudeProcesses;
  // アカウントごとの、いま動いている数。
  load: Map<string, number>;
  // cam のほかのプロバイダーが、直近の実行で使えなかった理由。
  troubles: Map<string, ProviderTrouble>;
  // 更新のための後回し。
  gate: Gate;
  // 持ち主の1回の許可を待つ操作。
  permits: Permits;
  // 会話ごとの bot。どれかの会話で動いている bot は消さない。
  members: Set<Members>;
  // bot の経過時間と所要時間を測る時計。
  awake: AwakeClock;
};

const byHome = new Map<string, Floor>();

export function floorOf(config: Config): Floor {
  const known = byHome.get(config.home);
  if (known) return known;
  const made: Floor = {
    slots: new Slots(config.maxBots),
    runs: new BotRuns(config),
    board: new Map(),
    approvals: new Approvals(approvalsDir(config.home)),
    processes: new ClaudeProcesses(config.home),
    load: new Map(),
    troubles: new Map(),
    gate: new Gate(config.home),
    permits: new Permits(),
    members: new Set(),
    awake: new AwakeClock(),
  };
  byHome.set(config.home, made);
  return made;
}
