import { ENTRANCE_AGENT } from "../shared/protocol.ts";
import type { Policy } from "./access.ts";
import { clashes } from "./agents.ts";
import { recordLocal } from "./botmaker.ts";
import { currentPolicy, runTurn, type TurnRequest, type TurnResult } from "./claude.ts";
import type { Config } from "./config.ts";
import { floorOf } from "./floor.ts";
import type { RunListeners } from "./journal.ts";
import { blockedBy, linkOf } from "./links.ts";
import { botDefaultsOf, ModelChoices, type Picked } from "./models.ts";
import { PROVIDERS, refusalOf } from "./providers.ts";
import { drive } from "./runtimes/drive.ts";
import { targetOf } from "./runtimes/target.ts";
import { chooseProfile } from "./profile.ts";
import { foreignAgents, prepareSpace } from "./space.ts";
import { warmOf } from "./warm.ts";

export function definitionsBlocked(config: Config, policy: Policy): string | undefined {
  const replaced = clashes(policy.agents).filter((clash) => clash.replacesDefault);
  if (replaced.length > 0) return `同じ name の bot があるので始めません。どちらが読まれるか決まらず、元の bot が差し替わります。片方の name を変えるか消してください: ${replaced.map((clash) => `${clash.name}（${clash.files.join("、")}）`).join("、")}`;
  const foreign = foreignAgents(config.space);
  if (foreign.length > 0) return `作業場所の側に bot の定義があるので始めません。リポジトリの定義より優先されるため、消してから送ってください: ${foreign.join("、")}`;
  return undefined;
}

export class Turns {
  readonly #models: ModelChoices;

  constructor(
    private readonly config: Config,
    private readonly listeners: RunListeners,
  ) {
    this.#models = listeners.models ?? new ModelChoices(config);
  }

  // 定義と設定は、返事か bot の始まりに1回だけ読む。途中で変わっても、その間は権限が広がらない。
  prepare(): Policy {
    const policy = currentPolicy(this.config);
    const blocked = definitionsBlocked(this.config, policy);
    if (blocked !== undefined) throw new Error(blocked);
    recordLocal(this.config.agentsDir, "手で変えた分");
    prepareSpace(this.config, policy.agents);
    return policy;
  }

  // 記録が無いまま resume を頼まない。
  async needRecord(sessionId: string | undefined): Promise<void> {
    const blocked = blockedBy(await (this.listeners.link ?? linkOf)(this.config.space, sessionId));
    if (blocked) throw new Error(blocked);
  }

  // bot の分の画面の選択。始まりに1回読んで、その bot が終わるまで同じ値を使う。
  pick(bot: string, policy: Policy): Promise<Picked | undefined> {
    return this.#models.resolve(botDefaultsOf(this.config, bot, policy.agents.find((agent) => agent.name === bot), targetOf(policy, bot)));
  }

  // CoS の次の返事を動かす、画面の選択。
  chosen(): Promise<Picked | undefined> {
    return this.#models.resolve();
  }

  // 1体ごとに、いま空いているアカウントを選んで1回動かす。
  async run({ picked, threads, ...request }: Omit<TurnRequest, "launcher" | "chosen"> & { picked?: Picked; threads?: Record<string, string> }, onProfile?: (profile: string) => void): Promise<TurnResult> {
    const { load } = floorOf(this.config);
    // CoS の分は返事を始めるたびに読む。動いている返事は、始まりの値のまま終わる。
    const chosen = request.bot === ENTRANCE_AGENT ? await this.#models.resolve() : picked;
    // 選べないプロバイダーの控えがあれば、ほかのプロバイダーで代わりに動かさない。
    if (chosen && "refused" in chosen) return { status: "error", detail: chosen.refused, text: "", durationMs: 0, rounds: 0, made: [], unread: request.letters };
    if (chosen?.provider !== undefined) return this.#elsewhere(chosen.provider, { ...request, chosen }, threads, onProfile);
    const slot = warmOf(this.config);
    const warm = request.bot === ENTRANCE_AGENT && request.resume === undefined ? slot.take(request.policy, chosen, load) : undefined;
    // アカウントは、起こしたときに選んだ物を使う。
    const choice = warm ? { ok: true as const, profile: warm.profile, launcher: warm.launcher } : await chooseProfile(this.config, load);
    if (!choice.ok) {
      slot.drop();
      this.listeners.onLimit?.(choice.limit, "all");
      return { status: "usage_limit", detail: choice.limit.message, limit: choice.limit, text: "", durationMs: 0, rounds: 0, made: [], unread: request.letters };
    }
    onProfile?.(choice.profile);
    load.set(choice.profile, (load.get(choice.profile) ?? 0) + 1);
    try {
      const result = await (this.listeners.turn ?? runTurn)(this.config, { ...request, chosen, launcher: choice.launcher, warm });
      if (result.limit) {
        slot.drop();
        this.listeners.onLimit?.(result.limit, choice.profile);
      }
      return result;
    } finally {
      warm?.discard();
      load.set(choice.profile, load.get(choice.profile)! - 1);
    }
  }

  // cam のほかのプロバイダー。アカウント選びと、画面全体の利用上限の表示は cam の物なので、通さない。
  async #elsewhere(provider: string, request: TurnRequest, threads: Record<string, string> | undefined, onProfile?: (profile: string) => void): Promise<TurnResult> {
    const nothing = { text: "", durationMs: 0, rounds: 0, made: [], unread: request.letters, provider };
    const refused = refusalOf(provider, this.#models.runtimes, targetOf(request.policy, request.bot));
    const runtime = this.#models.runtimes[provider];
    if (refused !== undefined || !runtime) return { status: "error", detail: refused, ...nothing };
    const { troubles } = floorOf(this.config);
    const known = troubles.get(provider);
    // 利用上限は、解除の時刻まで呼び直さない。
    if (known?.kind === "usage_limit" && (known.resetsAt ?? 0) * 1000 > Date.now()) {
      return { status: "usage_limit", detail: known.message, limit: { message: known.message, resetsAt: known.resetsAt }, ...nothing };
    }
    onProfile?.(provider);
    const label = PROVIDERS.find(({ id }) => id === provider)!.label;
    const result = await drive(this.config, label, runtime, request, threads?.[provider]);
    if (result.trouble) troubles.set(provider, result.trouble);
    else if (result.status === "done") troubles.delete(provider);
    return { ...result, provider };
  }
}
