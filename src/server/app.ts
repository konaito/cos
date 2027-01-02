import type { BotDetail, BotSummary, JobSummary, LimitInfo, LogEvent, ServerState, UpdateState } from "../shared/protocol.ts";
import type { Policy } from "./access.ts";
import { callerCheck, testClients, type CallerCheck } from "./commandcaller.ts";
import { clashes, lifeTurnsOf, memoryDirOf, readMemory, type AgentFile } from "./agents.ts";
import { Attention } from "./attention.ts";
import { currentPolicy } from "./claude.ts";
import { loadConfig, type Config } from "./config.ts";
import { ConversationManager } from "./conversations.ts";
import { jobStatsOf } from "./display.ts";
import { EventLogs } from "./events.ts";
import { floorOf } from "./floor.ts";
import { botDefaultsOf, ModelChoices, type BotDefaults } from "./models.ts";
import { ConversationSearch } from "./search.ts";
import { ThreadSuggester } from "./suggest.ts";
import { askTitle } from "./titles.ts";
import { warmOf } from "./warm.ts";
import { targetOf } from "./runtimes/target.ts";
import type { SearchResponse } from "../shared/search.ts";
import type { SuggestResponse } from "../shared/launcher.ts";
import { readJson, statusFile } from "./updatefiles.ts";

export class App {
  readonly config: Config;
  readonly logs = new EventLogs();
  readonly conversations: ConversationManager;
  readonly models: ModelChoices;
  readonly attention: Attention;
  private readonly conversationSearch: ConversationSearch;
  private readonly suggester: ThreadSuggester;
  private limit?: LimitInfo & { profile: string };
  private loadedLastRun?: Set<string>;
  private readonly read = new Map<string, { revision: number; events: LogEvent[] }>();
  version?: string;
  // コマンドを動かす要求の、呼び出し元の確かめ。
  readonly commandCaller: CallerCheck;

  constructor(config: Config = loadConfig(), commandCaller?: CallerCheck) {
    this.config = config;
    this.commandCaller = commandCaller ?? callerCheck(config.port, testClients(config.home));
    this.models = new ModelChoices(config);
    this.conversationSearch = new ConversationSearch(config);
    this.suggester = new ThreadSuggester(config, (id) => this.conversationSearch.digest(id), { limit: () => this.limit });
    this.conversations = new ConversationManager(config, this.logs, {
      models: this.models,
      title: (material) => askTitle(config, material),
      onLimit: (limit, profile) => {
        this.limit = { ...limit, profile };
      },
      onLoaded: (agents) => {
        this.loadedLastRun = new Set(agents);
      },
    });
    this.attention = new Attention(
      config.home,
      {
        conversations: () => this.conversations.list(),
        events: (id) => {
          const log = this.conversations.log(id);
          return { events: this.eventsOf(id), revision: log.revision, damaged: log.damaged, damagedAt: this.conversations.damagedAt(id), unwrittenFrom: log.unwrittenFrom, savedAt: this.conversations.savedAt(id) };
        },
        isRunning: (id, jobId) => this.conversations.isRunning(id, jobId),
        waiting: () => floorOf(config).slots.state.waiting,
      },
      { roots: [config.projectsDir, `${config.agentsRoot}.wt`], owner: config.github.owner },
    );
  }

  // 対応待ちは数秒ごとに全部の会話を聞くので、控えが変わらない間は出来事を写し直さない。
  private eventsOf(id: string): LogEvent[] {
    const log = this.conversations.log(id);
    const known = this.read.get(id);
    if (known?.revision === log.revision) return known.events;
    const events = log.read();
    this.read.set(id, { revision: log.revision, events });
    return events;
  }

  // 画面でプロバイダーとモデルを選べる bot。入口の CoS は、入力欄の下で選ぶ。
  botDefaults(): BotDefaults[] {
    const policy = currentPolicy(this.config);
    return policy.agents.filter((agent) => agent.loadable && !agent.entrance).map((agent) => botDefaultsOf(this.config, agent.name, agent, targetOf(policy, agent.name)));
  }

  search(query: string, signal: AbortSignal): Promise<SearchResponse> {
    return this.conversationSearch.search(this.conversations.list(), query, signal);
  }

  warm(): Promise<void> {
    return warmOf(this.config)
      .prepare(this.models, () => this.state().limit !== undefined)
      .catch((error) => console.error(`Claude Code を先に起こせなかった: ${String(error)}`));
  }

  cool(): void {
    warmOf(this.config).drop();
  }

  suggest(text: string, signal: AbortSignal): Promise<SuggestResponse> {
    return this.suggester.suggest(this.conversations.list(), text, signal);
  }

  standby(on: boolean): void {
    if (on) this.suggester.prepare(this.conversations.list());
    else this.suggester.release();
  }

  bots(): BotSummary[] {
    const jobs = this.conversations.jobs();
    const policy = currentPolicy(this.config);
    return policy.agents.map((agent) => this.summarize(agent, jobs, policy));
  }

  bot(name: string): BotDetail | undefined {
    const jobs = this.conversations.jobs();
    const policy = currentPolicy(this.config);
    const agent = policy.agents.find((candidate) => candidate.name === name);
    if (!agent) return undefined;
    const memoryDir = memoryDirOf(this.config.space, agent);
    return {
      ...this.summarize(agent, jobs, policy),
      definition: agent.raw,
      memoryDir,
      memory: readMemory(memoryDir),
      jobs: jobs.filter((job) => job.botId === agent.name),
    };
  }

  state(): ServerState {
    const expired = this.limit?.resetsAt !== undefined && this.limit.resetsAt * 1000 <= Date.now();
    return {
      agentsDir: this.config.agentsDir,
      settingsFile: this.config.settingsFile,
      space: this.config.space,
      limit: expired ? undefined : this.limit,
      limits: { maxTurns: this.config.maxTurns },
      version: this.version,
      update: this.update(),
    };
  }

  private update(): UpdateState {
    return { ...readJson<Omit<UpdateState, "holding">>(statusFile(this.config.home)), holding: floorOf(this.config).gate.holding };
  }

  private summarize(agent: AgentFile, jobs: JobSummary[], policy: Policy): BotSummary {
    const clash = clashes(policy.agents).find((candidate) => candidate.name === agent.name);
    // 画面用の計算の結果は、項目を名指しで取る。広げて混ぜると、権限の表示まで書き換えられる。
    const { jobCount, lastJobAt, runningJobs } = jobStatsOf(jobs.filter((job) => job.botId === agent.name));
    return {
      name: agent.name,
      origin: agent.origin,
      access: policy.of(agent.name).access,
      clash: clash && agent.loadable ? `同じ name の定義が重なっています（${clash.files.join("、")}）。${clash.replacesDefault ? "片方の name を変えるか消すまで、依頼を始めません" : "どちらが読まれるか決まらないので、権限は付きません"}` : undefined,
      description: agent.description,
      file: agent.file,
      tools: agent.tools,
      model: agent.model,
      memoryScope: agent.memory,
      maxTurns: agent.maxTurns,
      maxTotalTurns: agent.maxTurns === undefined ? undefined : lifeTurnsOf(agent.maxTurns),
      loadable: agent.loadable,
      skipReason: agent.skipReason,
      loadedLastRun: this.loadedLastRun ? this.loadedLastRun.has(agent.name) : undefined,
      entrance: agent.entrance,
      jobCount,
      lastJobAt,
      runningJobs,
      memoryFileCount: readMemory(memoryDirOf(this.config.space, agent)).length,
    };
  }
}
