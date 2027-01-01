import type { RunStatus } from "../shared/protocol.ts";
import type { Policy } from "./access.ts";
import type { Claims, HeldClaims } from "./claims.ts";
import type { Letter } from "./mail.ts";

// 更新のために止めた bot を、続きから動かすのに要る物。時間とターン数は、止める前の分も数える。
// spent は起動してから使った往復の数、turnRest は途中で切れた番の残り。
export type PausedBot = { ranMs: number; spent?: number; turnRest?: number; text: string; claims?: HeldClaims };

export type BotRecord = {
  id: string;
  bot: string;
  title: string;
  parentId?: string;
  sessionId?: string;
  // cam のほかのプロバイダーのセッション。
  threads?: Record<string, string>;
  startedAt: string;
  status: RunStatus | "running";
  // 途中で止まったときに渡す、作った物。
  made: string[];
  // まだ bot に渡っていない文。サーバーが止まっても残す。
  inbox?: Letter[];
  // 止める操作を受けた。始まる前にサーバーが止まっても、始め直さない。
  stopped?: true;
  // サーバーの更新のために止めた。サーバーを立て直しても、続きから自動で動かす。
  paused?: PausedBot;
};

// startedAt は、スリープを除く時計（awake.ts）の時刻。
export type Life = { abort: AbortController; policy: Policy; claims: Claims; startedAt: number; wake: () => void; ended: Promise<void> };
// handed は、claude に渡したが、読まれたと分かっていない文。サーバーが止まったら、次に渡し直す。
export type Member = { record: BotRecord; inbox: Letter[]; handed: Letter[]; doing: string; waitingForSlot: boolean; quiet: boolean; life?: Life };

// 会話1つの中の bot。終わった bot も、続きを頼めるように残す。
export class Members {
  readonly #all = new Map<string, Member>();
  // 後回しが解けたら動かす bot。始まる前にサーバーが止まった分と、更新のために止めた分。
  readonly unstarted = new Set<string>();

  constructor(
    records: BotRecord[],
    private readonly persist: (records: BotRecord[]) => void,
  ) {
    for (const record of records) this.add(record, record.inbox ?? []);
  }

  add(record: BotRecord, inbox: Letter[]): Member {
    const member: Member = { record, inbox, handed: [], doing: "", waitingForSlot: false, quiet: false };
    this.#all.set(record.id, member);
    return member;
  }

  get(id: string): Member | undefined {
    return this.#all.get(id);
  }

  parentOf({ record }: Member): Member | undefined {
    return record.parentId === undefined ? undefined : this.#all.get(record.parentId);
  }

  // parentId は、CoS が立てた bot なら undefined。
  children(parentId: string | undefined): Member[] {
    return this.all.filter((member) => member.record.parentId === parentId);
  }

  get all(): Member[] {
    return [...this.#all.values()];
  }

  get live(): (Member & { life: Life })[] {
    return this.all.filter((member): member is Member & { life: Life } => member.life !== undefined);
  }

  isRunning(id: string): boolean {
    return this.#all.get(id)?.life !== undefined || this.unstarted.has(id);
  }

  save(): void {
    this.persist(
      this.all.map(({ record, inbox, handed }) => {
        const unsent = [...handed, ...inbox];
        return { ...record, inbox: unsent.length > 0 ? unsent : undefined };
      }),
    );
  }
}
