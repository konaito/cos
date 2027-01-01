import { query, type ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { BotModelSettings, Effort, ModelChoice, ModelFallback, ModelOption, ModelSettings, ProviderInfo } from "../shared/protocol.ts";
import type { AgentFile } from "./agents.ts";
import type { Config } from "./config.ts";
import { sessionEnv } from "./env.ts";
import { floorOf } from "./floor.ts";
import { modelChoiceFile } from "./guard.ts";
import { chooseProfile } from "./profile.ts";
import { DEFAULT_PROVIDER, PROVIDERS, refusalOf } from "./providers.ts";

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
export type BotDefaults = { name: string; model?: string; effort?: string };
// 画面の選択を、1回の実行に使う形にした物。refused は、動かせない理由。
export type Picked = { model?: string; effort?: Effort } | { refused: string };

export const defaultModelOf = (config: Config, agent: Pick<AgentFile, "model"> | undefined): string | undefined =>
  config.botModel ?? (agent?.model === "inherit" ? undefined : agent?.model) ?? config.model;

export const botDefaultsOf = (config: Config, name: string, agent: AgentFile | undefined): BotDefaults => ({ name, model: defaultModelOf(config, agent), effort: agent?.effort });

const EFFORT_BY_DEFINITION = "定義に effort があるので、そちらを使います";
const optionsOf = (models: ModelInfo[]): ModelOption[] => offered(models).map((model) => ({ value: model.value, label: model.displayName, efforts: effortsOf(model) }));
const providersOf = ({ models, failure }: Listed): ProviderInfo[] =>
  PROVIDERS.map(({ id, label, unavailable }) => ({
    id,
    label,
    available: unavailable === undefined,
    reason: unavailable ?? (id === DEFAULT_PROVIDER ? failure : undefined),
    models: id === DEFAULT_PROVIDER ? optionsOf(models) : [],
  }));

// 画面で選んだ、CoS と bot のプロバイダー、モデル、effort。会話をまたいで共通で、サーバーを立て直しても残る。
export class ModelChoices {
  #cache?: { at: number; models: Promise<ModelInfo[]> };

  constructor(
    private readonly config: Config,
    private readonly list: ListModels = () => askClaude(config),
  ) {}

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
  #choice(models: ModelInfo[], stored: Stored, bot?: BotDefaults): ModelChoice {
    if (refusalOf(stored.provider) !== undefined) return { provider: String(stored.provider) };
    return this.#accepted(models, stored, bot);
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
      providers: providersOf(listed),
      models: optionsOf(listed.models),
      fallback: this.#fallback(listed.models),
      choice: this.#choice(listed.models, this.#stored(undefined)),
    };
  }

  async botSettings(bots: BotDefaults[]): Promise<BotModelSettings> {
    const listed = await this.#listed();
    return {
      providers: providersOf(listed),
      bots: bots.map((bot) => ({
        name: bot.name,
        fallback: this.#fallback(listed.models, bot),
        choice: this.#choice(listed.models, this.#stored(bot.name), bot),
        ...(bot.effort === undefined ? {} : { effortNote: EFFORT_BY_DEFINITION }),
      })),
    };
  }

  // 受け付けない値が1つでもあれば、何も変えずに理由を返す。bot が無ければ CoS の分。
  async choose(wanted: { provider?: unknown; model?: unknown; effort?: unknown }, bot?: BotDefaults): Promise<{ refused: string } | undefined> {
    const refused = refusalOf(wanted.provider);
    if (refused !== undefined) return { refused };
    const accepted = wanted.model === undefined && wanted.effort === undefined ? {} : this.#accepted(await this.#models(), wanted, bot);
    if ((wanted.model !== undefined && accepted.model === undefined) || (wanted.effort !== undefined && accepted.effort === undefined)) return { refused: "使えないモデルか effort" };
    this.#save(bot?.name, accepted);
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
    const refused = refusalOf(stored.provider);
    if (refused !== undefined) return { refused: `${refused}。${bot ? "設定画面" : "入力欄の左下"}で ${DEFAULT_PROVIDER} を選び直してください` };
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
