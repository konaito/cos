import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { join } from "node:path";
import type { Policy } from "./access.ts";
import type { Approvals } from "./approvals.ts";
import { looseCommands, programOf } from "./commands.ts";
import type { Github } from "./config.ts";
import { createsRepo, createViolation } from "./creates.ts";
import { operands, readFlags, singleGh } from "./ghargs.ts";
import { commandOf, denyFixable } from "./hooks.ts";
import { isTrusted, NO_OWNER, ownedRepo, writableRepo } from "./owners.ts";
import { postViolation } from "./posts.ts";
import { pushViolation } from "./pushes.ts";
import { workRoot } from "./workplace.ts";
import type { PrFacts, RepoFacts, World } from "./world.ts";

// bot の定義とサーバーのコードがある repo（github.ownRepos）では、どの PR もマージできると、bot が自分の柵を外せる。
// サーバーが読み込むコードは、画面に出すためだけの計算でも足さない。見張りと同じプロセスで動くので、書き換えると見張りを外せる。
// views.ts は型だけで、実行時に読み込まれない。test/boundary.test.ts が確かめる。
const OWN_REPO_MERGEABLE = [
  /^src\/shared\/views\.ts$/,
  /^README\.md$/,
  /^docs\/.+\.(md|png|jpe?g|webp|gif|svg)$/,
  /^src\/web\/.+\.(tsx?|css|html|md|svg|png|jpe?g|webp|ico|woff2)$/,
  /^\.claude\/skills\/verify-cos\/.+\.(md|ts)$/,
  /^test\/web-[\w-]+\.test\.tsx?$/,
];
const VERIFY_COS = ".claude/skills/verify-cos/";
// Claude Code が読む指示と、vite が src/web を根にして探し、ビルドのときに動かす設定。
const STEERS_BOT_OR_BUILD = /(^|\/)(\.[^/]*|(claude|claude\.local|agents)\.md|[^/]+\.config\.[^/]+)(\/|$)/i;

export function mergeableInOwnRepo(path: string): boolean {
  const rest = path.startsWith(VERIFY_COS) ? path.slice(VERIFY_COS.length) : path;
  return OWN_REPO_MERGEABLE.some((pattern) => pattern.test(path)) && !STEERS_BOT_OR_BUILD.test(rest);
}

const SHA = /^[0-9a-f]{40}$/;

const MERGE_API = /pulls\/[^/\s]+\/merge\b|repos\/[^\s]+\/merges\b|mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch/;

export function triesMerge(command: string): boolean {
  return looseCommands(command).some(([path = "", ...args]) => {
    const name = programOf(path);
    if (name === "gh") {
      const [group, verb] = operands(args);
      return (group === "pr" && verb === "merge") || (group === "api" && MERGE_API.test(args.join(" ")));
    }
    return name === "curl" && MERGE_API.test(args.join(" "));
  });
}

const SHOWN_FILES = 10;

async function ownRepoMergeViolation(repo: string, number: number, pr: PrFacts, world: World): Promise<string | undefined> {
  const files = await world.files(repo, number);
  if (files.length === 0 || files.length !== pr.changedFiles) return `${repo}#${number} の変更ファイルの一覧（${files.length}件）が、PR の件数（${pr.changedFiles}件）と合わない。マージは持ち主がする`;
  const paths = files.flatMap(({ path, previousPath }) => (previousPath === undefined ? [path] : [path, previousPath]));
  const outside = [...new Set(paths)].filter((path) => !mergeableInOwnRepo(path));
  if (outside.length === 0) return undefined;
  const more = outside.length > SHOWN_FILES ? ` ほか${outside.length - SHOWN_FILES}件` : "";
  return `${repo}#${number} は、bot がマージしてよい範囲の外に触っている（${outside.slice(0, SHOWN_FILES).join("、")}${more}）。PR はこのまま残し、マージは持ち主がする`;
}

type Merge = { repo: string; number: number; head: string };

// 決まった形のマージだけを読む。形が違えば、止める理由を返す。
function readMerge(command: string, github: Github): Merge | string {
  const form = `gh pr merge <番号> -R ${github.owner}/<repo> --squash --match-head-commit <verifier が合格にした head の40桁> --author-email ${github.commitEmail}`;
  const args = singleGh(command, "pr", "merge");
  if (!args) return `マージは単独のコマンドで打つ（${form}）`;
  const flags = readFlags(
    args,
    { "-R": "repo", "--repo": "repo", "--match-head-commit": "head", "--author-email": "email", "-A": "email" },
    { "-s": "squash", "--squash": "squash" },
  );
  if (typeof flags === "string") return `マージで ${flags}（${form}）`;
  const [number = "", ...extra] = flags.rest;
  const head = flags.values.get("head") ?? "";
  if (!/^\d+$/.test(number) || extra.length > 0 || !flags.switches.has("squash") || !SHA.test(head)) return `マージの形が違う（${form}）`;
  if (flags.values.get("email") !== github.commitEmail) return `マージに --author-email ${github.commitEmail} を付ける。無いと主のメールが名義に出る`;
  const repo = flags.values.get("repo");
  return ownedRepo(repo, github) ?? { repo: repo!, number: Number(number), head };
}

async function prViolation({ repo, number, head }: Merge, facts: RepoFacts, world: World): Promise<string | undefined> {
  const { github } = world;
  const pr = await world.pr(repo, number);
  if (pr.state !== "OPEN") return `${repo}#${number} は ${pr.state}`;
  if (pr.isDraft) return `${repo}#${number} は下書き`;
  if (pr.author.toLowerCase() !== github.owner!.toLowerCase() || pr.crossRepository) return `${repo}#${number} は ${github.owner} の PR ではない`;
  if (pr.base !== facts.defaultBranch) return `${repo}#${number} の base が ${facts.defaultBranch} ではない`;
  if (pr.head !== head) return `合格の後に head が ${pr.head} へ動いた。もう一度 verifier に検証を頼む`;
  for (const issue of pr.closes) {
    const { author } = await world.view("issue", issue.repo, String(issue.number), ["author"]);
    if (!isTrusted(author, github)) return `${repo}#${number} は、${github.owner} でない人の issue（${issue.repo}#${issue.number}）を閉じる PR。PR はこのまま残し、マージは持ち主がする`;
  }
  if (github.ownRepos.includes(repo.toLowerCase())) {
    const outside = await ownRepoMergeViolation(repo, number, pr, world);
    if (outside) return outside;
  }
  const waiting = pr.checks.filter((check) => check.state !== "passed");
  if (waiting.length > 0) return `CI が通っていない（${waiting.map((check) => `${check.name}: ${check.state}`).join("、")}）`;
  return undefined;
}

async function mergeViolation(command: string, approvals: Approvals, world: World): Promise<string | undefined> {
  const { github } = world;
  if (!github.owner || !github.commitEmail) return NO_OWNER;
  if (github.ownRepos.length === 0) return "CoS 自身の repo がどれか分からないので、マージを通さない。設定ファイルの github.ownRepos に書く";
  const merge = readMerge(command, github);
  if (typeof merge === "string") return merge;

  const { repo, number, head } = merge;
  const approved = approvals.head(repo, number);
  if (!approved && approvals.problem) return `${approvals.problem}。verifier にもう一度だけ検証を頼み、それでも同じなら ${github.owner} に返す`;
  if (!approved) return `${repo}#${number} に verifier の合格の控えが無い。verifier に検証を頼む`;
  if (approved !== head) return `verifier が合格にした head は ${approved} で、${head} ではない`;

  const facts = await writableRepo(repo, world);
  return typeof facts === "string" ? facts : prViolation(merge, facts, world);
}

async function workerViolation(command: string, cwd: string, place: string, world: World): Promise<string | undefined> {
  if (createsRepo(command)) return createViolation(command, cwd, place, world);
  return (await pushViolation(command, cwd, world)) ?? (await postViolation(command, cwd, world));
}

export function guardAuthority(policy: Policy, space: string, approvals: Approvals, world: World): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash") return {};
    const command = commandOf(input.tool_input);
    const bot = input.agent_type;
    try {
      let reason: string | undefined;
      if (triesMerge(command)) {
        reason = policy.is(bot, "manage") ? await mergeViolation(command, approvals, world) : `マージするのは ${policy.nameOf("manage")} だけ。${bot ?? "この bot"} はマージしない`;
      } else if (policy.is(bot, "implement")) {
        reason = await workerViolation(command, input.cwd, join(workRoot(space), bot!), world);
      }
      return reason ? denyFixable(reason) : {};
    } catch (error) {
      return denyFixable(`通してよいかを確かめられなかった（${String(error).slice(0, 200)}）`);
    }
  };
}
