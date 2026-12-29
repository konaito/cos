import { Claims, claimRunner, type HeldClaims } from "./claims.ts";
import type { Config } from "./config.ts";
import { floorOf } from "./floor.ts";
import type { CrewPorts } from "./journal.ts";
import type { BotRecord, Member, Members } from "./members.ts";

// 会話1つの中の bot が持つ、issue の担当。下の bot は、立てた bot の担当を一緒に使う。
export class CrewClaims {
  #releasing: Promise<void> = Promise.resolve();

  constructor(
    private readonly crewId: string,
    private readonly config: Config,
    private readonly ports: Pick<CrewPorts, "load" | "save">,
    private readonly members: Members,
  ) {}

  // held は、更新のために止める前に、この bot が持っていた担当。
  of(member: Member, held?: HeldClaims): Claims {
    if (held) {
      const claims = this.#open(held.id);
      claims.resume(held);
      return claims;
    }
    return this.members.parentOf(member)?.life?.claims ?? this.#open(`${this.#ownId(member.record)}${Date.now().toString(36)}`);
  }

  // 立てた側が止まった後に始まり直した bot は、担当を自分で持っている。
  ownedBy(record: BotRecord, claims: Claims): boolean {
    return record.parentId === undefined || claims.id.startsWith(this.#ownId(record));
  }

  // サーバーが落ちた、通信が切れた、で外せなかった担当を外し直す。先に外さないと、同じ issue を頼み直したときに、自分の残りをほかの担当と読んで断る。
  releaseLeftovers(): Promise<void> {
    this.#releasing = this.#releasing.then(async () => {
      const live = this.members.all.flatMap(({ record, life }) => life?.claims.id ?? record.paused?.claims?.id ?? []);
      const left = (this.ports.load().claims ?? []).filter((session) => !live.some((id) => session.startsWith(`${id}:`)));
      if (left.length > 0) await this.#open(`cos:${this.crewId}:leftover`, left).releaseAll();
    });
    return this.#releasing;
  }

  #ownId(record: BotRecord): string {
    return `cos:${this.crewId}:${record.id}-`;
  }

  #open(id: string, leftovers: string[] = []): Claims {
    const save = (sessions: string[]) => {
      const others = (this.ports.load().claims ?? []).filter((session) => !session.startsWith(`${id}:`) && !leftovers.includes(session));
      this.ports.save({ claims: [...others, ...sessions] });
    };
    return new Claims(id, claimRunner(this.config.tracker?.script, this.config.space), save, leftovers, undefined, floorOf(this.config).board);
  }
}
