import { query, type ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Effort, ModelChoice, ModelSettings } from "../shared/protocol.ts";
import type { Config } from "./config.ts";
import { sessionEnv } from "./env.ts";
import { floorOf } from "./floor.ts";
import { modelChoiceFile } from "./guard.ts";
import { chooseProfile } from "./profile.ts";

// 一覧は Claude Code を新しくすると変わるので、ときどき聞き直す。
const CACHE_MS = 60 * 60_000;
const LIST_TIMEOUT_MS = 30_000;

export type ListModels = () => Promise<ModelInfo[]>;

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

// 画面で選んだ、CoS のモデルと effort。会話をまたいで1つで、サーバーを立て直しても残る。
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

  #stored(): { model?: unknown; effort?: unknown } {
    const file = modelChoiceFile(this.config.home);
    if (!existsSync(file)) return {};
    try {
      return (JSON.parse(readFileSync(file, "utf8")) as object | null) ?? {};
    } catch (error) {
      console.error(`選んだモデルの控えを読めないので、既定で動かす: ${String(error)}`);
      return {};
    }
  }

  // 「選ばない」ときに動くモデル。一覧に無い名前（COS_MODEL で版まで指定した物など）は、effort を選ばせない。
  #fallback(models: ModelInfo[]): ModelInfo | undefined {
    return models.find(({ value, resolvedModel }) => value === this.config.model || resolvedModel === this.config.model);
  }

  // いま受け付ける値だけを残す。
  #accepted(models: ModelInfo[], stored: { model?: unknown; effort?: unknown }): ModelChoice {
    const model = offered(models).find(({ value }) => value === stored.model);
    const effort = effortsOf(model ?? this.#fallback(models)).find((level) => level === stored.effort);
    return { ...(model ? { model: model.value } : {}), ...(effort ? { effort } : {}) };
  }

  async settings(): Promise<ModelSettings> {
    const models = await this.#models();
    const fallback = this.#fallback(models);
    return {
      models: offered(models).map((model) => ({ value: model.value, label: model.displayName, efforts: effortsOf(model) })),
      fallback: { label: fallback?.displayName ?? this.config.model ?? "", efforts: effortsOf(fallback), effort: this.config.effort },
      choice: this.#accepted(models, this.#stored()),
    };
  }

  // 受け付けない値が1つでもあれば、何も変えずに undefined を返す。
  async choose(wanted: { model?: unknown; effort?: unknown }): Promise<ModelSettings | undefined> {
    const accepted = this.#accepted(await this.#models(), wanted);
    if ((wanted.model !== undefined && accepted.model === undefined) || (wanted.effort !== undefined && accepted.effort === undefined)) return undefined;
    const file = modelChoiceFile(this.config.home);
    if (accepted.model === undefined && accepted.effort === undefined) rmSync(file, { force: true });
    else {
      mkdirSync(this.config.home, { recursive: true });
      writeFileSync(file, JSON.stringify(accepted));
    }
    return this.settings();
  }

  // CoS を動かすときの値。undefined なら、環境変数の設定のまま動かす。
  async resolve(): Promise<{ model?: string; effort?: Effort } | undefined> {
    const stored = this.#stored();
    if (stored.model === undefined && stored.effort === undefined) return undefined;
    let models: ModelInfo[];
    try {
      models = await this.#models();
    } catch (error) {
      console.error(`モデルの一覧を確かめられないので、既定で動かす: ${String(error)}`);
      return undefined;
    }
    const { model, effort } = this.#accepted(models, stored);
    // 選んだモデルに無い段階は、COS_EFFORT の値でも渡さない。
    const usable = model === undefined || effortsOf(offered(models).find(({ value }) => value === model)).some((level) => level === this.config.effort);
    return { model: model ?? this.config.model, effort: effort ?? (usable ? this.config.effort : undefined) };
  }
}
