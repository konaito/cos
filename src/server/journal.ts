import type { Estimate, EventBody, LimitInfo, PersistedBody, RunStatus } from "../shared/protocol.ts";
import type { AwakeClock } from "./awake.ts";
import type { runTurn } from "./claude.ts";
import type { EventLog, TimedEvent } from "./events.ts";
import { keptOf, type Kept } from "./kept.ts";
import { Ledger } from "./ledger.ts";
import type { linkOf } from "./links.ts";
import type { Letter } from "./mail.ts";
import type { BotRecord } from "./members.ts";
import type { ModelChoices } from "./models.ts";
import type { MakeTitle } from "./titles.ts";
import { work } from "./stalls.ts";

// サーバーを立て直しても要る、CoS の側の覚え。opening は、返事に渡したが Claude Code がまだ始まっていない文。
// 読まれずに残った文は、会話の記録（run_finished の carried）にある。
// paused は、更新のために途中で止めた返事があることと、その返事に持ち主の文が届いていたか。
type Pending = { opening: Letter[]; noticesWanted: boolean; held: boolean; noStarts: boolean; startsLeft?: number; paused?: { byOwner: boolean } };
// sessionId は Claude Code の物。ほかのプロバイダーの物は threads に分けて持ち、記録の確かめと取り込みに混ぜない。
export type CrewState = { sessionId?: string; threads?: Record<string, string>; lastStatus?: RunStatus; bots?: BotRecord[]; claims?: string[]; catalog?: string; kept?: Kept; pending?: Pending };

export type RunListeners = {
  onLimit?: (limit: LimitInfo, profile: string) => void;
  onLoaded?: (agents: string[]) => void;
  // 試験で Claude Code の代わりに入れる。
  turn?: typeof runTurn;
  link?: typeof linkOf;
  models?: ModelChoices;
  // 無ければ、題は作らない。
  title?: MakeTitle;
};

export type CrewPorts = RunListeners & {
  log: EventLog;
  load: () => CrewState;
  save: (patch: CrewState) => void;
  // bot の所要時間の見込み。
  estimate?: (botId: string, followUp: boolean) => Estimate;
};

// 会話の JSON に残す物（kept）が変わる出来事。
const CHANGES_KEPT = new Set<PersistedBody["kind"]>(["user_queued", "user_canceled", "user", "run_finished"]);

export class Journal {
  readonly ledger: Ledger;

  constructor(
    private readonly ports: Pick<CrewPorts, "log" | "save" | "estimate">,
    private readonly clock: AwakeClock,
  ) {
    this.ledger = new Ledger(ports.log.read());
  }

  // スリープしていた時間を進めない時刻。bot の経過時間は、これの差で出す。
  now(): number {
    return this.clock.now();
  }

  // 見込みは画面に添えるだけなので、出せなくても bot は始める。
  estimate(botId: string, followUp: boolean): Estimate | undefined {
    try {
      return this.ports.estimate?.(botId, followUp);
    } catch (error) {
      console.error(`${botId} の所要時間を集計できない: ${String(error)}`);
      return undefined;
    }
  }

  append(event: PersistedBody, at?: string): void {
    work("journal", () => {
      // 寝た分の記録を、起きた後の出来事より前に書く。
      this.clock.tick();
      this.ledger.apply(event);
      this.ports.log.append(event, at);
      if (CHANGES_KEPT.has(event.kind)) this.ports.save({ kept: keptOf(this.ports.log.read()) });
    });
  }

  emit(event: EventBody): void {
    if (event.kind === "text_delta") this.ports.log.emitTransient(event);
    else this.append(event);
  }

  // ターミナルで続けた分を、会話に足す。
  adopt(events: TimedEvent[]): void {
    for (const { at, body } of events) this.append(body, at);
  }

}
