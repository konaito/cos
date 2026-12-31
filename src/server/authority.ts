import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { join } from "node:path";
import type { Policy } from "./access.ts";
import { apiViolation } from "./apiwrites.ts";
import type { Approvals } from "./approvals.ts";
import { looseCommands, programOf } from "./commands.ts";
import type { Github } from "./config.ts";
import { createsRepo, createViolation } from "./creates.ts";
import { callableBots } from "./delegation.ts";
import { operands, readFlags, singleGh } from "./ghargs.ts";
import { commandOf, refuseFixable } from "./hooks.ts";
import { isTrusted, NO_OWNER, ownedRepo, writableRepo } from "./owners.ts";
import { postViolation } from "./posts.ts";
import { pushViolation } from "./pushes.ts";
import { workRoot } from "./workplace.ts";
import type { PrFacts, RepoFacts, World } from "./world.ts";

const SHA = /^[0-9a-f]{40}$/;

const MERGE_API = /pulls\/[^/\s]+\/merge\b|repos\/[^\s]+\/merges\b|mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch/;

// 引用と展開が済んだ1つのコマンドを見る。
export function mergesPr([path = "", ...args]: string[]): boolean {
  const name = programOf(path);
  if (name === "gh") {
    const [group, verb] = operands(args);
    return (group === "pr" && verb === "merge") || (group === "api" && MERGE_API.test(args.join(" ")));
  }
  return name === "curl" && MERGE_API.test(args.join(" "));
}

export const triesMerge = (command: string): boolean => looseCommands(command).some(mergesPr);

type Merge = { repo: string; number: number; head: string };

function readMerge(command: string, github: Github): Merge | string {
  const form = `gh pr merge <番号> -R ${github.owner}/<repo> --squash --match-head-commit <verifier が合格にした head の40桁> --author-email ${github.commitEmail}`;
  const args = singleGh(command, "pr", "merge");
  if (!args) return `マージは単独のコマンドで実行してください（形を直す: ${form}）`;
  const flags = readFlags(
    args,
    { "-R": "repo", "--repo": "repo", "--match-head-commit": "head", "--author-email": "email", "-A": "email" },
    { "-s": "squash", "--squash": "squash" },
  );
  if (typeof flags === "string") return `マージの指定を読めませんでした。${flags}（形を直す: ${form}）`;
  const [number = "", ...extra] = flags.rest;
  const head = flags.values.get("head") ?? "";
  if (!/^\d+$/.test(number) || extra.length > 0 || !flags.switches.has("squash") || !SHA.test(head)) return `マージコマンドの形式が違います（形を直す: ${form}）`;
  if (flags.values.get("email") !== github.commitEmail) return `マージに --author-email ${github.commitEmail} を付けてください。付けないと、メインのメールアドレスがコミットの名義に出ます（形を直す）`;
  const repo = flags.values.get("repo");
  return ownedRepo(repo, github) ?? { repo: repo!, number: Number(number), head };
}

async function prViolation({ repo, number, head }: Merge, facts: RepoFacts, world: World): Promise<string | undefined> {
  const { github } = world;
  const pr = await world.pr(repo, number);
  if (pr.state !== "OPEN") return `${repo}#${number} は ${pr.state} です`;
  if (pr.isDraft) return `${repo}#${number} は下書きです`;
  if (pr.author.toLowerCase() !== github.owner!.toLowerCase() || pr.crossRepository) return `${repo}#${number} は ${github.owner} の PR ではありません`;
  if (pr.base !== facts.defaultBranch) return `${repo}#${number} の base が ${facts.defaultBranch} ではありません`;
  if (pr.head !== head) return `合格の後に head が ${pr.head} に変わりました。もう一度 verifier に検証を依頼してください（形を直す: 合格した head でマージする）`;
  for (const issue of pr.closes) {
    const { author } = await world.view("issue", issue.repo, String(issue.number), ["author"]);
    if (!isTrusted(author, github)) return `${repo}#${number} は、${github.owner} でない人の issue（${issue.repo}#${issue.number}）を閉じる PR です。PR はこのまま残してください。マージは持ち主が行います`;
  }
  const waiting = pr.checks.filter((check) => check.state !== "passed");
  if (waiting.length > 0) return `CI が通っていません（${waiting.map((check) => `${check.name}: ${check.state}`).join("、")}）`;
  return undefined;
}

export async function mergeViolation(command: string, approvals: Approvals, world: World): Promise<string | undefined> {
  const { github } = world;
  if (!github.owner || !github.commitEmail) return NO_OWNER;
  const merge = readMerge(command, github);
  if (typeof merge === "string") return merge;

  const { repo, number, head } = merge;
  const approved = approvals.head(repo, number);
  if (!approved && approvals.problem) return `${approvals.problem}。verifier にもう一度だけ検証を依頼し、それでも同じなら ${github.owner} に判断を任せてください（形を直す）`;
  if (!approved) return `${repo}#${number} に verifier の合格の記録がありません。verifier に検証を依頼してください（形を直す: 合格の報告を受けてから、もう一度マージする）`;
  if (approved !== head) return `verifier が合格にした head は ${approved} で、${head} ではありません（形を直す: いまの head が合格でなければ verifier に検証を依頼し、合格した SHA でマージする）`;

  const facts = await writableRepo(repo, world);
  return typeof facts === "string" ? facts : prViolation(merge, facts, world);
}

async function workerViolation(command: string, cwd: string, place: string, world: World): Promise<string | undefined> {
  if (createsRepo(command)) return createViolation(command, cwd, place, world);
  return (await pushViolation(command, cwd, world)) ?? (await postViolation(command, cwd, world));
}

// マージするのは、verifier を立てるマネージャーだけ。ほかのマネージャー（bot-maker）はマージしない。
export const mergers = (policy: Policy) => policy.agents.filter((agent) => policy.is(agent.name, "manage") && callableBots(agent)?.some((name) => policy.is(name, "verify"))).map((agent) => agent.name);

export function guardAuthority(policy: Policy, space: string, approvals: Approvals, world: World): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash") return {};
    const command = commandOf(input.tool_input);
    const bot = input.agent_type;
    try {
      let reason: string | undefined;
      if (triesMerge(command)) {
        reason = mergers(policy).includes(bot ?? "") ? await mergeViolation(command, approvals, world) : `マージするのは ${mergers(policy)[0] ?? "マネージャー"} だけです。${bot ?? "この bot"} はマージできません`;
      } else {
        const implement = policy.is(bot, "implement");
        reason = await apiViolation(command, input.cwd, implement, world);
        if (implement) reason ??= await workerViolation(command, input.cwd, join(workRoot(space), bot!), world);
      }
      return reason ? refuseFixable(reason) : {};
    } catch (error) {
      return refuseFixable(`通してよいかを確認できませんでした（${String(error).slice(0, 200)}）`);
    }
  };
}
