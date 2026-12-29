import type { StopScope } from "../shared/protocol.ts";
import { BotLives } from "./botlives.ts";
import { Bots } from "./bots.ts";
import { currentPolicy } from "./claude.ts";
import type { Config } from "./config.ts";
import { CrewClaims } from "./crewclaims.ts";
import type { TimedEvent } from "./events.ts";
import { floorOf } from "./floor.ts";
import { Journal, type CrewPorts } from "./journal.ts";
import { Members } from "./members.ts";
import { Replies } from "./replies.ts";
import { Turns } from "./turns.ts";

export type { CrewState } from "./journal.ts";

// 会話1つの中の、CoS と bot。返事（replies.ts）と bot（bots.ts、botlives.ts）を組み合わせ、外からの操作を受ける。
export class Crew {
  readonly #journal: Journal;
  readonly #members: Members;
  readonly #claims: CrewClaims;
  readonly #replies: Replies;
  readonly #bots: Bots;

  constructor(
    readonly id: string,
    private readonly config: Config,
    ports: CrewPorts,
  ) {
    const turns = new Turns(config, ports);
    this.#journal = new Journal(ports);
    this.#members = new Members(ports.load().bots ?? [], (bots) => ports.save({ bots }));
    this.#claims = new CrewClaims(id, config, ports, this.#members);
    this.#replies = new Replies(config, ports, this.#journal, turns, this.#members, (policy) => this.#bots.leadOf(undefined, policy));
    const lives = new BotLives(config, this.#journal, turns, this.#members, this.#claims, this.#replies, (jobId, policy) => this.#bots.leadOf(jobId, policy));
    this.#bots = new Bots(this.#journal, this.#members, lives, this.#replies, () => currentPolicy(config));
  }

  get replying(): boolean {
    return this.#replies.running;
  }

  // 返事か bot のプロセスか後片付けが、いま進んでいる。後回しで止めてある分は数えない。
  get busy(): boolean {
    return this.replying || this.#members.live.length > 0;
  }

  get running(): boolean {
    return this.busy || this.#members.unstarted.size > 0;
  }

  isRunning(jobId: string): boolean {
    return this.#members.isRunning(jobId);
  }

  recover(): void {
    this.#replies.closeInterrupted();
    this.#replies.restore();
    this.#bots.closeInterrupted();
    this.#replies.save();
    this.release();
  }

  // 後回しが解けたら、待たせていた bot と返事を始める。
  release(): void {
    if (floorOf(this.config).gate.holding) return;
    this.#bots.startUnstarted();
    this.#replies.save();
    this.#replies.pump();
  }

  releaseLeftovers(): Promise<void> {
    return this.#claims.releaseLeftovers();
  }

  send(text: string, messageId: string, images?: string[]): void {
    this.#replies.send(text, messageId, images);
  }

  cancel(messageId: string): boolean {
    return this.#replies.cancel(messageId);
  }

  stop(scope: StopScope): boolean {
    const bots = scope === "all" && this.#bots.stopAll();
    return this.#replies.stop() || bots;
  }

  stopBot(jobId: string): boolean {
    return this.#bots.stop(jobId);
  }

  async settled(): Promise<void> {
    while (this.busy) await Promise.all([this.#replies.done, ...this.#members.live.map((member) => member.life.ended)]);
  }

  // ターミナルで続けた分を、会話に足す。
  adopt(events: TimedEvent[]): void {
    this.#journal.adopt(events);
  }
}
