import type { BotDetail, BotSummary, JobSummary, LimitInfo, ServerState } from "../shared/protocol.ts";
import type { Policy } from "./access.ts";
import { clashes, memoryDirOf, readMemory, type AgentFile } from "./agents.ts";
import { currentPolicy } from "./claude.ts";
import { loadConfig, type Config } from "./config.ts";
import { ConversationManager } from "./conversations.ts";
import { EventLogs } from "./events.ts";
import { ModelChoices } from "./models.ts";

export class App {
  readonly config: Config;
  readonly logs = new EventLogs();
  readonly conversations: ConversationManager;
  readonly models: ModelChoices;
  private limit?: LimitInfo & { profile: string };
  private loadedLastRun?: Set<string>;

  constructor(config: Config = loadConfig()) {
    this.config = config;
    this.models = new ModelChoices(config);
    this.conversations = new ConversationManager(config, this.logs, {
      models: this.models,
      onLimit: (limit, profile) => {
        this.limit = { ...limit, profile };
      },
      onLoaded: (agents) => {
        this.loadedLastRun = new Set(agents);
      },
    });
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
      limits: { maxTurns: this.config.maxTurns, timeoutMs: this.config.timeoutMs },
    };
  }

  private summarize(agent: AgentFile, jobs: JobSummary[], policy: Policy): BotSummary {
    const clash = clashes(policy.agents).find((candidate) => candidate.name === agent.name);
    const own = jobs.filter((job) => job.botId === agent.name);
    return {
      name: agent.name,
      origin: agent.origin,
      access: policy.of(agent.name).access,
      missingAccess: policy.missing(agent),
      clash: clash && agent.loadable ? `同じ name の定義が重なっています（${clash.files.join("、")}）。${clash.replacesDefault ? "片方の name を変えるか消すまで、依頼を始めません" : "どちらが読まれるか決まらないので、権限は付きません"}` : undefined,
      description: agent.description,
      file: agent.file,
      tools: agent.tools,
      model: agent.model,
      memoryScope: agent.memory,
      maxTurns: agent.maxTurns,
      loadable: agent.loadable,
      skipReason: agent.skipReason,
      loadedLastRun: this.loadedLastRun ? this.loadedLastRun.has(agent.name) : undefined,
      entrance: agent.entrance,
      jobCount: own.length,
      lastJobAt: own[0]?.startedAt,
      runningJobs: own
        .filter((job) => job.status === "running")
        .map(({ jobId, conversationId, description, startedAt }) => ({ jobId, conversationId, description, startedAt })),
      memoryFileCount: readMemory(memoryDirOf(this.config.space, agent)).length,
    };
  }
}
