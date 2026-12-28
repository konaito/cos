import type { BotSummary } from "../../shared/protocol.ts";

// 入口の窓口は仕事の記録が残らないが毎回使われるので、時刻を見ずに一番上へ置く。
function groupOf(bot: BotSummary): number {
  if (bot.entrance) return 0;
  return bot.loadable && bot.lastJobAt ? 1 : 2;
}

// 最近使った bot を上にする。一度も使っていない bot と読み込めない定義は、下に名前順で置く。
export function byRecentUse(bots: BotSummary[]): BotSummary[] {
  return [...bots].sort((a, b) => {
    const group = groupOf(a);
    return group - groupOf(b) || (group === 1 ? b.lastJobAt!.localeCompare(a.lastJobAt!) : 0) || a.name.localeCompare(b.name);
  });
}
