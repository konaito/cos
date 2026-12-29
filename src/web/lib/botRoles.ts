import type { BotSummary } from "../../shared/protocol.ts";

const MAX_ROLE = 120;
const FIRST_SENTENCE = /^.*?(?:。|[.!?](?=\s|$)|$)/m;

function roleOf(description: string): string {
  const sentence = FIRST_SENTENCE.exec(description.trim())![0];
  return sentence.length > MAX_ROLE ? `${sentence.slice(0, MAX_ROLE)}…` : sentence;
}

// 返事の中で色を付ける bot の名前と、その役割。入口の名前はこのサービスやリポジトリの名前としても出るので、入れない。
export function botRoles(bots: BotSummary[]): [name: string, role: string][] {
  return bots.filter((bot) => bot.loadable && !bot.entrance).map((bot) => [bot.name, roleOf(bot.description)]);
}
