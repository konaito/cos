import { startup } from "@anthropic-ai/claude-agent-sdk";
import { rmSync } from "node:fs";
import { ENTRANCE_AGENT } from "../shared/protocol.ts";
import type { Policy } from "./access.ts";
import { memoryDirOf, readMemory } from "./agents.ts";
import { currentPolicy, turnOptions, type Opened, type TurnRequest, type Warmed, type Who, type Wires } from "./claude.ts";
import type { Config } from "./config.ts";
import { entranceDesk, leadOfDesk, type Lead } from "./desk.ts";
import { floorOf } from "./floor.ts";
import { denyFinal } from "./hooks.ts";
import type { ModelChoices, Picked } from "./models.ts";
import { chooseProfile } from "./profile.ts";
import { readSettings } from "./settings.ts";
import { prepareSpace } from "./space.ts";
import { definitionsBlocked } from "./turns.ts";

// 送らずに置いた分を終わらせるまでの長さ。アカウントの選択と定義が古くなりすぎない長さにする。
export const WARM_TTL_MS = 3 * 60_000;

export type Claim = Warmed & { profile: string; launcher?: string; discard: () => void };
type Bound = { wires: Wires; lead: Lead; byOwner: () => boolean };
type Held = {
  key: string;
  load: string;
  until: number;
  ready: boolean;
  timer: ReturnType<typeof setTimeout>;
  profile: string;
  launcher?: string;
  open: (bound: Bound, mail: Parameters<Opened["query"]>[0]) => ReturnType<Opened["query"]>;
  abort: AbortController;
  camUsage: Opened["camUsage"];
  discard: () => void;
};

// 起こした後に変わると、使えなくなる物。
function keyOf(config: Config, policy: Policy, chosen: Picked | undefined): string {
  const entrance = policy.agents.find((agent) => agent.name === ENTRANCE_AGENT);
  const memory = entrance ? readMemory(memoryDirOf(config.space, entrance)) : [];
  return JSON.stringify([policy.agents, readSettings(config.settingsFile).bots, chosen ?? null, memory]);
}

const loadOf = (load: ReadonlyMap<string, number>) => JSON.stringify([...load].filter(([, count]) => count > 0).sort());

// 新しい会話の CoS の返事に使う Claude Code を、1本だけ先に起こして持つ。起こすだけで、文は渡さない。
export class WarmSlot {
  #held?: Held;
  #preparing?: { round: number; done: Promise<void> };
  // drop と take の度に進める。待っている間に進んだら、起こさない。
  #round = 0;

  constructor(
    private readonly config: Config,
    private readonly start: typeof startup = startup,
    private readonly ttlMs = WARM_TTL_MS,
  ) {}

  get holding(): boolean {
    return this.#held !== undefined;
  }

  get ready(): boolean {
    return this.#held?.ready === true;
  }

  prepare(models: ModelChoices, limited: () => boolean): Promise<void> {
    if (this.#preparing?.round === this.#round) return this.#preparing.done;
    const preparing = { round: this.#round, done: Promise.resolve() };
    preparing.done = this.#prepare(models, limited).finally(() => {
      if (this.#preparing === preparing) this.#preparing = undefined;
    });
    this.#preparing = preparing;
    return preparing.done;
  }

  async #prepare(models: ModelChoices, limited: () => boolean): Promise<void> {
    const round = this.#round;
    const { gate, load } = floorOf(this.config);
    if (gate.holding || limited()) return this.#release();
    const chosen = await models.resolve();
    // cam のほかのプロバイダーと、選べない控えでは起こさない。
    if (chosen && ("refused" in chosen || chosen.provider !== undefined)) return this.#release();
    const policy = currentPolicy(this.config);
    if (definitionsBlocked(this.config, policy) !== undefined) return this.#release();
    const key = keyOf(this.config, policy, chosen);
    if (this.#held && this.#usable(this.#held, key, load)) return;
    const choice = await chooseProfile(this.config, load);
    if (round !== this.#round || gate.holding || limited()) return;
    this.#release();
    if (!choice.ok) return;
    prepareSpace(this.config, policy.agents);
    this.#held = this.#spawn(key, loadOf(load), policy, chosen, choice);
  }

  #usable(held: Held, key: string, load: ReadonlyMap<string, number>): boolean {
    return held.key === key && held.load === loadOf(load) && Date.now() < held.until;
  }

  #spawn(key: string, load: string, policy: Policy, chosen: Picked | undefined, { profile, launcher }: { profile: string; launcher?: string }): Held {
    let bound: Bound | undefined;
    const unbound = denyFinal("まだ返事が始まっていないので、道具は使えません");
    const lead = () => bound!.lead;
    const desk = entranceDesk(policy, {
      start: (job) => lead().start(job),
      list: () => lead().list(),
      tell: (id, text) => lead().tell(id, text),
      stop: (id) => lead().stop(id),
    });
    const wires: Wires = {
      hold: async (...args) => bound?.wires.hold(...args) ?? unbound,
      take: async (...args) => bound?.wires.take(...args) ?? {},
      stderr: (data) => bound?.wires.stderr(data),
    };
    const abort = new AbortController();
    const who = { bot: ENTRANCE_AGENT, policy, desk, chosen: chosen as Who["chosen"], byOwner: () => bound?.byOwner() ?? false };
    const { options, camUsage } = turnOptions(this.config, launcher, who, wires, abort);
    const spawn = options.spawnClaudeCodeProcess!;
    let pid: number | undefined;
    options.spawnClaudeCodeProcess = (spawning) => {
      const child = spawn(spawning);
      pid = (child as { pid?: number }).pid;
      child.once("exit", () => {
        pid = undefined;
        // 引き取る前に落ちた分は使わない。
        if (this.#held?.abort === abort) this.#release();
      });
      return child;
    };
    const starting = this.start({ options });
    const discard = () => {
      clearTimeout(held.timer);
      abort.abort();
      // SDK の中断は約3秒待ってから止めるので、その間、代わりに立てた claude と CPU を取り合う（2027-01-02、0.3.358）。
      try {
        if (pid !== undefined) process.kill(-pid, "SIGTERM");
      } catch {
        // もう終わっている。
      }
      const clean = () => {
        const mark = options.env?.COS_CONFINE_MARK;
        // 始まりの hook が置いた目印は、Bash を使わない分には消す者がいない。
        if (mark) rmSync(mark, { force: true });
      };
      starting.then((query) => query.close()).then(clean, clean);
    };
    const timer = setTimeout(() => this.#held === held && this.#release(), this.ttlMs);
    timer.unref?.();
    let query: Awaited<ReturnType<typeof startup>> | undefined;
    const held: Held = {
      key,
      load,
      until: Date.now() + this.ttlMs,
      ready: false,
      timer,
      profile,
      launcher,
      abort,
      camUsage,
      discard,
      open: (next, mail) => {
        bound = next;
        return query!.query(mail);
      },
    };
    starting.then(
      (warmed) => {
        query = warmed;
        held.ready = true;
      },
      (error) => {
        if (this.#held !== held) return;
        console.error(`Claude Code を先に起こせなかった: ${String(error)}`);
        this.#release();
      },
    );
    return held;
  }

  // 返事を始める側が引き取る。起こし終わっていない分は待たずに捨てる。
  take(policy: Policy, chosen: Picked | undefined, load: ReadonlyMap<string, number>): Claim | undefined {
    this.#round++;
    const held = this.#held;
    if (!held) return undefined;
    if (!held.ready || floorOf(this.config).gate.holding || !this.#usable(held, keyOf(this.config, policy, chosen), load)) {
      this.#release();
      return undefined;
    }
    this.#held = undefined;
    clearTimeout(held.timer);
    let opened = false;
    return {
      profile: held.profile,
      launcher: held.launcher,
      open: (wires: Wires, request: TurnRequest) => {
        const lead = request.desk && leadOfDesk(request.desk);
        if (!lead) return undefined;
        opened = true;
        const byOwner = () => request.byOwner?.() ?? false;
        return { abort: held.abort, camUsage: held.camUsage, query: (mail) => held.open({ wires, lead, byOwner }, mail) };
      },
      discard: () => {
        if (!opened) held.discard();
      },
    };
  }

  drop(): void {
    this.#round++;
    this.#release();
  }

  #release(): void {
    const held = this.#held;
    this.#held = undefined;
    held?.discard();
  }
}

const slots = new Map<string, WarmSlot>();

export function warmOf(config: Config): WarmSlot {
  const known = slots.get(config.home);
  if (known) return known;
  const made = new WarmSlot(config);
  slots.set(config.home, made);
  return made;
}
