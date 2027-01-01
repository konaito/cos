import { query, type ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { BotModelSettings, Effort, ModelChoice, ModelFallback, ModelOption, ModelSettings, ProviderInfo, ProviderTrouble } from "../shared/protocol.ts";
import type { AgentFile } from "./agents.ts";
import type { Config } from "./config.ts";
import { sessionEnv } from "./env.ts";
import { floorOf } from "./floor.ts";
import { modelChoiceFile } from "./guard.ts";
import { chooseProfile } from "./profile.ts";
import { builtinRuntimes, DEFAULT_PROVIDER, PROVIDERS, reasonAgainst, refusalOf } from "./providers.ts";
import { TroubleError, type Listing, type Runtimes, type Target } from "./runtimes/types.ts";

// 一覧は Claude Code を新しくすると変わるので、ときどき聞き直す。
const CACHE_MS = 60 * 60_000;
const LIST_TIMEOUT_MS = 30_000;

type ListModels = () => Promise<ModelInfo[]>;

// 使える値は、動かす Claude Code に聞く。文を1つも送らないので、利用枠は使わない。
async function askClaude(config: Config): Promise<ModelInfo[]> {
  const profile = await chooseProfile(config, floorOf(config).load);
  if (!profile.ok) throw new Error(profile.limit.message);
  mkdirSync(config.space, { recursive: true });
  const silent = Promise.withResolvers<void>();
  const asking = query({
    prompt: (async function* () {
      await silent.promise;
    })(),
    options: {
      cwd: config.space,
      settingSources: ["project"],
      strictMcpConfig: true,
      persistSession: false,
      env: sessionEnv(process.env, config.camHome === undefined),
      pathToClaudeCodeExecutable: profile.launcher,
      spawnClaudeCodeProcess: (spawning) => floorOf(config).processes.spawn(spawning, () => {}),
    },
  });
  const timer = setTimeout(() => asking.close(), LIST_TIMEOUT_MS);
  try {
    return await asking.supportedModels();
  } finally {
    clearTimeout(timer);
    silent.resolve();
    asking.close();
  }
}

// 画面に出すのは別名（sonnet など）だけにする。default は「選ばない」と紛らわしく、版を固定した名前は古い版が並ぶ。
const offered = (models: ModelInfo[]) => models.filter(({ value, resolvedModel }) => value !== "default" && value !== resolvedModel);
const effortsOf = (model: ModelInfo | undefined): Effort[] => (model?.supportsEffort ? (model.supportedEffortLevels ?? []) : []);

type Stored = { provider?: unknown; model?: unknown; effort?: unknown };
type StoredFile = Stored & { bots?: Record<string, Stored> };
type Listed = { models: ModelInfo[]; failure?: string };

// 画面で選んでいない bot が動くモデルと、定義が決めている effort。
export type BotDefaults = { name: string; model?: string; effort?: string; target: Target };
// 画面の選択を、1回の実行に使う形にした物。refused は、動かせない理由。
export type Picked = { provider?: string; model?: string; effort?: string } | { refused: string };

export const defaultModelOf = (config: Config, agent: Pick<AgentFile, "model"> | undefined): string | undefined =>
  config.botModel ?? (agent?.model === "inherit" ? undefined : agent?.model) ?? config.model;

// 相手が分からなければ、道具を絞る相手として扱う。
export const botDefaultsOf = (config: Config, name: string, agent: AgentFile | undefined, target: Target = "fenced"): BotDefaults => ({ name, model: defaultModelOf(config, agent), effort: agent?.effort, target });

const EFFORT_BY_DEFINITION = "定義に effort があるので、そちらを使います";
const optionsOf = (models: ModelInfo[]): ModelOption[] => offered(models).map((model) => ({ value: model.value, label: model.displayName, efforts: effortsOf(model) }));
const USER_RULES = "利用者の Claude Code の hook と deny は、このプロバイダーでは効きません";

// 定義の model と effort は Claude Code の名前なので、ほかのプロバイダーには使わない。
const pickFrom = ({ models, defaultModel }: Listing, stored: Stored): { model?: string; effort?: string } => {
  const model = models.find(({ value }) => value === stored.model);
  const efforts = (model ?? models.find(({ value }) => value === defaultModel))?.efforts ?? [];
  const effort = efforts.find((level) => level === stored.effort);
  return { ...(model ? { model: model.value } : {}), ...(effort ? { effort } : {}) };
};

const fallbackFrom = ({ models, defaultModel }: Listing): ModelFallback => {
  const found = models.find(({ value }) => value === defaultModel);
  return { label: found?.label ?? "プロバイダーの既定", efforts: found?.efforts ?? [] };
};

// 画面で選んだ、CoS と bot のプロバイダー、モデル、effort。会話をまたいで共通で、サーバーを立て直しても残る。
export class ModelChoices {
  #cache?: { at: number; models: Promise<ModelInfo[]> };
  readonly #listings = new Map<string, { at: number; listing: Promise<Listing> }>();
  #saving: Promise<unknown> = Promise.resolve();
  checkTimeoutMs = 20_000;

  constructor(
    private readonly config: Config,
    private readonly list: ListModels = () => askClaude(config),
    readonly runtimes: Runtimes = builtinRuntimes(),
  ) {}

  // 持ち主の確かめ（lsof）の長さはまちまちなので、保存は受け取った順に1つずつする。
  // 返らない確かめが、後の保存と読み込みを止め続けないように、待つ時間に上限を置く。
  inOrder<C, T>(checked: Promise<C>, expired: C, save: (checked: C) => Promise<T>): Promise<T> {
    const bounded = new Promise<C>((resolve, reject) => {
      const timer = setTimeout(() => resolve(expired), this.checkTimeoutMs);
      checked.finally(() => clearTimeout(timer)).then(resolve, reject);
    });
    bounded.catch(() => {});
    const done = this.#saving.then(async () => save(await bounded));
    this.#saving = done.catch(() => {});
    return done;
  }

  saved(): Promise<unknown> {
    return this.#saving;
  }

  #listing(id: string): Promise<Listing> {
    const known = this.#listings.get(id);
    if (known && Date.now() - known.at < CACHE_MS) return known.listing;
    const entry = { at: Date.now(), listing: Promise.resolve().then(() => this.runtimes[id]!.list(this.config)) };
    this.#listings.set(id, entry);
    entry.listing.catch(() => {
      if (this.#listings.get(id) === entry) this.#listings.delete(id);
    });
    return entry.listing;
  }

  #trouble(id: string): ProviderTrouble | undefined {
    const { troubles } = floorOf(this.config);
    const known = troubles.get(id);
    if (known?.resetsAt !== undefined && known.resetsAt * 1000 <= Date.now()) troubles.delete(id);
    return troubles.get(id);
  }

  // 誰も選んでいないプロバイダーには聞かない。聞くとコマンドが起き、置き場とログインのリンクが出来る。
  #chosen(): Set<unknown> {
    const { bots, provider } = this.#file();
    return new Set([provider, ...Object.values(bots ?? {}).map((bot) => bot.provider)]);
  }

  async #providers({ models, failure }: Listed, target?: Target): Promise<ProviderInfo[]> {
    const chosen = this.#chosen();
    return Promise.all(
      PROVIDERS.map(async ({ id, label }): Promise<ProviderInfo> => {
        if (id === DEFAULT_PROVIDER) return { id, label, available: true, reason: failure, models: optionsOf(models) };
        const reason = reasonAgainst(id, this.runtimes, target);
        const runtime = this.runtimes[id];
        if (reason !== undefined || !runtime) return { id, label, available: false, reason, ...(runtime ? { restricted: true as const } : {}), models: [] };
        const shown = { id, label, available: true, note: [runtime.note, USER_RULES].filter(Boolean).join("。") };
        if (!chosen.has(id)) return { ...shown, models: [], fallback: { label: "プロバイダーの既定", efforts: [] } };
        try {
          const listing = await this.#listing(id);
          return { ...shown, models: listing.models, fallback: fallbackFrom(listing), trouble: this.#trouble(id) };
        } catch (error) {
          console.error(`${label} のモデルの一覧を取れなかった: ${String(error)}`);
          const fallback = { label: "プロバイダーの既定", efforts: [] };
          if (error instanceof TroubleError) return { ...shown, models: [], fallback, trouble: error.trouble };
          return { ...shown, models: [], fallback, trouble: this.#trouble(id), reason: `モデルの一覧を取れません（${String(error).slice(0, 200)}）` };
        }
      }),
    );
  }

  #models(): Promise<ModelInfo[]> {
    if (this.#cache && Date.now() - this.#cache.at < CACHE_MS) return this.#cache.models;
    const models = this.list().then((found) => {
      if (found.length === 0) throw new Error("Claude Code がモデルの一覧を返さなかった");
      return found;
    });
    const entry = { at: Date.now(), models };
    this.#cache = entry;
    models.catch(() => {
      if (this.#cache === entry) this.#cache = undefined;
    });
    return models;
  }

  // 一覧を取れなくても、保存されたプロバイダーを見せて選び直せるようにする。
  async #listed(): Promise<Listed> {
    try {
      return { models: await this.#models() };
    } catch (error) {
      console.error(`モデルの一覧を取れなかった: ${String(error)}`);
      return { models: [], failure: `モデルの一覧を取れません（${String(error).slice(0, 200)}）` };
    }
  }

  #file(): StoredFile {
    const file = modelChoiceFile(this.config.home);
    if (!existsSync(file)) return {};
    try {
      return (JSON.parse(readFileSync(file, "utf8")) as StoredFile | null) ?? {};
    } catch (error) {
      console.error(`選んだモデルの控えを読めないので、既定で動かす: ${String(error)}`);
      return {};
    }
  }

  #stored(bot: string | undefined): Stored {
    const { bots, ...entrance } = this.#file();
    if (bot === undefined) return entrance;
    return (bots && Object.hasOwn(bots, bot) ? bots[bot] : undefined) ?? {};
  }

  // 「選ばない」ときに動くモデル。一覧に無い名前（COS_MODEL で版まで指定した物など）は、effort を選ばせない。
  #find(models: ModelInfo[], name: string | undefined): ModelInfo | undefined {
    return models.find(({ value, resolvedModel }) => value === name || resolvedModel === name);
  }

  // いま受け付ける値だけを残す。
  #accepted(models: ModelInfo[], stored: Stored, bot?: BotDefaults): { model?: string; effort?: Effort } {
    const model = offered(models).find(({ value }) => value === stored.model);
    const efforts = bot?.effort === undefined ? effortsOf(model ?? this.#find(models, bot ? bot.model : this.config.model)) : [];
    const effort = efforts.find((level) => level === stored.effort);
    return { ...(model ? { model: model.value } : {}), ...(effort ? { effort } : {}) };
  }

  // 選べないプロバイダーの控えは、そのまま見せる。既定に見せると、動かない理由が分からない。
  async #choice(models: ModelInfo[], stored: Stored, bot?: BotDefaults): Promise<ModelChoice> {
    if (refusalOf(stored.provider, this.runtimes, bot?.target ?? "entrance") !== undefined) return { provider: String(stored.provider) };
    if (stored.provider === undefined || stored.provider === DEFAULT_PROVIDER) return this.#accepted(models, stored, bot);
    const provider = String(stored.provider);
    const listing = await this.#listing(provider).catch(() => undefined);
    return { provider, ...(listing ? pickFrom(listing, stored) : {}) };
  }

  #fallback(models: ModelInfo[], bot?: BotDefaults): ModelFallback {
    const name = bot ? bot.model : this.config.model;
    const found = this.#find(models, name);
    const label = found?.displayName ?? name ?? "";
    if (bot?.effort !== undefined) return { label, efforts: [], effort: bot.effort as Effort };
    return { label, efforts: effortsOf(found), effort: this.config.effort };
  }

  async settings(): Promise<ModelSettings> {
    const listed = await this.#listed();
    return {
      providers: await this.#providers(listed, "entrance"),
      models: optionsOf(listed.models),
      fallback: this.#fallback(listed.models),
      choice: await this.#choice(listed.models, this.#stored(undefined)),
    };
  }

  async botSettings(bots: BotDefaults[]): Promise<BotModelSettings> {
    const listed = await this.#listed();
    return {
      providers: await this.#providers(listed),
      bots: await Promise.all(
        bots.map(async (bot) => {
          const refusals = Object.entries(this.runtimes).flatMap(([id, runtime]) => {
            const reason = runtime?.refuses(bot.target);
            return reason === undefined ? [] : [[id, reason] as const];
          });
          return {
            name: bot.name,
            fallback: this.#fallback(listed.models, bot),
            choice: await this.#choice(listed.models, this.#stored(bot.name), bot),
            ...(bot.effort === undefined ? {} : { effortNote: EFFORT_BY_DEFINITION }),
            ...(refusals.length > 0 ? { refusals: Object.fromEntries(refusals) } : {}),
          };
        }),
      ),
    };
  }

  // 受け付けない値が1つでもあれば、何も変えずに理由を返す。bot が無ければ CoS の分。
  async choose(wanted: { provider?: unknown; model?: unknown; effort?: unknown }, bot?: BotDefaults): Promise<{ refused: string } | undefined> {
    const refused = refusalOf(wanted.provider, this.runtimes, bot?.target ?? "entrance");
    if (refused !== undefined) return { refused };
    const provider = wanted.provider === undefined || wanted.provider === DEFAULT_PROVIDER ? undefined : String(wanted.provider);
    let accepted: { model?: string; effort?: string } = {};
    if (wanted.model !== undefined || wanted.effort !== undefined) {
      if (provider === undefined) accepted = this.#accepted(await this.#models(), wanted, bot);
      else {
        try {
          accepted = pickFrom(await this.#listing(provider), wanted);
        } catch (error) {
          return { refused: `モデルの一覧を取れません（${String(error).slice(0, 200)}）` };
        }
      }
    }
    if ((wanted.model !== undefined && accepted.model === undefined) || (wanted.effort !== undefined && accepted.effort === undefined)) return { refused: "使えないモデルか effort" };
    this.#save(bot?.name, { ...(provider === undefined ? {} : { provider }), ...accepted });
    return undefined;
  }

  #save(bot: string | undefined, choice: Stored): void {
    const { bots: others, ...entrance } = this.#file();
    const empty = Object.keys(choice).length === 0;
    const bots = new Map(Object.entries(others ?? {}));
    if (bot !== undefined) {
      if (empty) bots.delete(bot);
      else bots.set(bot, choice);
    }
    const next: StoredFile = { ...(bot === undefined ? choice : entrance), ...(bots.size > 0 ? { bots: Object.fromEntries(bots) } : {}) };
    const file = modelChoiceFile(this.config.home);
    if (Object.keys(next).length === 0) rmSync(file, { force: true });
    else {
      mkdirSync(this.config.home, { recursive: true });
      writeFileSync(file, JSON.stringify(next));
    }
  }

  // CoS か bot を動かすときの値。undefined なら、画面の選択が無いときと同じに動かす。
  async resolve(bot?: BotDefaults): Promise<Picked | undefined> {
    const stored = this.#stored(bot?.name);
    const refused = refusalOf(stored.provider, this.runtimes, bot?.target ?? "entrance");
    if (refused !== undefined) return { refused: `${refused}。${bot ? "設定画面" : "入力欄の左下"}で ${DEFAULT_PROVIDER} を選び直してください` };
    if (stored.provider !== undefined && stored.provider !== DEFAULT_PROVIDER) {
      const provider = String(stored.provider);
      if (stored.model === undefined && stored.effort === undefined) return { provider };
      // 一覧を取れない理由は、実行が画面に出す。
      const listing = await this.#listing(provider).catch(() => undefined);
      return { provider, ...(listing ? pickFrom(listing, stored) : {}) };
    }
    if (stored.model === undefined && stored.effort === undefined) return undefined;
    let models: ModelInfo[];
    try {
      models = await this.#models();
    } catch (error) {
      console.error(`モデルの一覧を確かめられないので、既定で動かす: ${String(error)}`);
      return undefined;
    }
    const { model, effort } = this.#accepted(models, stored, bot);
    // 選んだモデルに無い段階は、COS_EFFORT の値でも渡さない。
    const usable = model === undefined || effortsOf(offered(models).find(({ value }) => value === model)).some((level) => level === this.config.effort);
    return { model: model ?? (bot ? bot.model : this.config.model), effort: effort ?? (usable ? this.config.effort : undefined) };
  }
}
