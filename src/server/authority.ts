import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { Policy } from "./access.ts";
import { SealedHeads } from "./approvals.ts";
import type { Config, Github } from "./config.ts";
import { looseCommands } from "./devguard.ts";
import { isInside, type Visibility } from "./guard.ts";
import { parseSimpleCommands, singleGh } from "./readonly.ts";
import { workRoot } from "./workplace.ts";

// bot の定義とサーバーのコードがある repo（github.ownRepos）では、どの PR もマージできると、bot が自分の柵を外せる。
const OWN_REPO_MERGEABLE = [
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

// 持ち主の repo なら、その名前。
export function ownedName(repo: string, { owner }: Github): string | undefined {
  const [holder = "", name = "", ...rest] = repo.split("/");
  return owner !== undefined && rest.length === 0 && holder.toLowerCase() === owner.toLowerCase() && /^[A-Za-z0-9][\w.-]*$/.test(name) ? name : undefined;
}

export const NO_OWNER = "設定ファイルに github.owner と github.commitEmail が無いので、GitHub に書く操作は通さない";
const SHA = /^[0-9a-f]{40}$/;

export type RepoFacts = { nameWithOwner: string; visibility: Visibility; isFork: boolean; defaultBranch: string };
export type Check = { name: string; state: "passed" | "failed" | "pending" };
export type PrFacts = {
  state: string;
  isDraft: boolean;
  author: string;
  crossRepository: boolean;
  base: string;
  head: string;
  checks: Check[];
  changedFiles: number;
  closes: { repo: string; number: number }[];
};
export type ChangedFile = { path: string; previousPath?: string };
export type Outgoing = { emails: string[]; files: string[]; text: string };
export type Seed = { root: string; branch: string; commits: number; dirty: boolean; remotes: number; files: string[]; text: string };

export type Thread = "issue" | "pr";

export type World = {
  home: string;
  github: Github;
  projectsDir: string;
  view: (kind: Thread, repo: string, selector: string, fields: string[]) => Promise<Record<string, unknown>>;
  authors: (kind: Thread, repo: string) => Promise<string[]>;
  repo: (repo: string) => Promise<RepoFacts | undefined>;
  pr: (repo: string, number: number) => Promise<PrFacts>;
  files: (repo: string, number: number) => Promise<ChangedFile[]>;
  pushUrls: (dir: string, remote: string) => Promise<string[]>;
  outgoing: (dir: string, remote: string, branch: string) => Promise<Outgoing>;
  seed: (dir: string) => Promise<Seed>;
  exists: (path: string) => boolean;
  read: (path: string) => string;
};

export class Approvals {
  readonly #sealed: SealedHeads;

  constructor(dir: string) {
    this.#sealed = new SealedHeads(dir);
  }

  static key(repo: string, number: number): string {
    return `${repo.toLowerCase()}#${number}`;
  }

  get problem(): string | undefined {
    return this.#sealed.problem;
  }

  head(repo: string, number: number): string | undefined {
    return this.#sealed.read().get(Approvals.key(repo, number));
  }

  record(report: string): void {
    const verdicts = [...report.matchAll(/^[\s*#`>-]*(?:1\.\s*)?判定[:：][\s*`]*(合格|不合格|判定できない)[\s*`]+([\w.-]+\/[\w.-]+)#(\d+)\s+([0-9a-f]{40})\b/gm)];
    this.#sealed.update((heads) => {
      if (verdicts.length !== 1) {
        // どの PR の判定か読めない報告は、番号が出てくる PR の前の合格も取り消す。
        for (const key of [...heads.keys()]) {
          if (new RegExp(`(#|pull/)${key.split("#")[1]}(?!\\d)`).test(report)) heads.delete(key);
        }
        return;
      }
      const [, verdict, repo, number, head] = verdicts[0]!;
      const key = Approvals.key(repo!, Number(number));
      heads.delete(key);
      if (verdict === "合格") heads.set(key, head!);
    });
  }
}

function operands(args: string[]): string[] {
  const found: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-R" || args[i] === "--repo" || args[i] === "--hostname") i++;
    else if (!args[i]!.startsWith("-")) found.push(args[i]!);
  }
  return found;
}

const MERGE_API = /pulls\/[^/\s]+\/merge\b|repos\/[^\s]+\/merges\b|mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch/;

export function triesMerge(command: string): boolean {
  return looseCommands(command).some(([path = "", ...args]) => {
    const name = path.split("/").at(-1);
    if (name === "gh") {
      const [group, verb] = operands(args);
      return (group === "pr" && verb === "merge") || (group === "api" && MERGE_API.test(args.join(" ")));
    }
    return name === "curl" && MERGE_API.test(args.join(" "));
  });
}

type Flags = { values: Map<string, string>; switches: Set<string>; rest: string[] };

function readFlags(args: string[], valued: Record<string, string>, switched: Record<string, string>): Flags | string {
  const flags: Flags = { values: new Map(), switches: new Set(), rest: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) {
      flags.rest.push(arg);
      continue;
    }
    const at = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = at < 0 ? arg : arg.slice(0, at);
    if (Object.hasOwn(valued, name)) {
      const value = at < 0 ? args[++i] : arg.slice(at + 1);
      if (value === undefined) return `${name} の値が無い`;
      if (flags.values.has(valued[name]!)) return `${name} が2回ある`;
      flags.values.set(valued[name]!, value);
    } else if (at < 0 && Object.hasOwn(switched, name)) flags.switches.add(switched[name]!);
    else return `${arg} は付けない`;
  }
  return flags;
}

function ownedRepo(repo: string | undefined, github: Github): string | undefined {
  if (!github.owner || !github.commitEmail) return NO_OWNER;
  if (repo === undefined) return `宛先を -R ${github.owner}/<repo> で書く`;
  return ownedName(repo, github) !== undefined ? undefined : `${repo} は ${github.owner} の repo ではない`;
}

export async function writableRepo(repo: string, world: World): Promise<RepoFacts | string> {
  const wrong = ownedRepo(repo, world.github);
  if (wrong) return wrong;
  const facts = await world.repo(repo);
  if (!facts) return `${repo} が GitHub に無い`;
  if (facts.nameWithOwner.toLowerCase() !== repo.toLowerCase()) return `${repo} は ${facts.nameWithOwner} に移っている`;
  if (facts.isFork) return `${repo} は他人の repo の fork`;
  return facts;
}

const SHOWN_FILES = 10;

async function ownRepoMergeViolation(repo: string, number: number, pr: PrFacts, world: World): Promise<string | undefined> {
  const files = await world.files(repo, number);
  if (files.length === 0 || files.length !== pr.changedFiles) return `${repo}#${number} の変更ファイルの一覧（${files.length}件）が、PR の件数（${pr.changedFiles}件）と合わない。マージは持ち主がする`;
  const paths = files.flatMap(({ path, previousPath }) => (previousPath === undefined ? [path] : [path, previousPath]));
  const outside = [...new Set(paths)].filter((path) => !mergeableInOwnRepo(path));
  if (outside.length === 0) return undefined;
  const more = outside.length > SHOWN_FILES ? ` ほか${outside.length - SHOWN_FILES}件` : "";
  return `${repo}#${number} は、bot がマージしてよい画面と文書の範囲の外に触っている（${outside.slice(0, SHOWN_FILES).join("、")}${more}）。PR はこのまま残し、マージは持ち主がする`;
}

export function mergeForm({ owner, commitEmail }: Github): string {
  return `gh pr merge <番号> -R ${owner}/<repo> --squash --match-head-commit <verifier が合格にした head の40桁> --author-email ${commitEmail}`;
}

export async function mergeViolation(command: string, approvals: Approvals, world: World): Promise<string | undefined> {
  const { github } = world;
  if (!github.owner || !github.commitEmail) return NO_OWNER;
  if (github.ownRepos.length === 0) return "CoS 自身の repo がどれか分からないので、マージを通さない。設定ファイルの github.ownRepos に書く";
  const MERGE_FORM = mergeForm(github);
  const args = singleGh(command, "pr", "merge");
  if (!args) return `マージは単独のコマンドで打つ（${MERGE_FORM}）`;
  const flags = readFlags(
    args,
    { "-R": "repo", "--repo": "repo", "--match-head-commit": "head", "--author-email": "email", "-A": "email" },
    { "-s": "squash", "--squash": "squash" },
  );
  if (typeof flags === "string") return `マージで ${flags}（${MERGE_FORM}）`;
  const [number = "", ...extra] = flags.rest;
  const head = flags.values.get("head") ?? "";
  if (!/^\d+$/.test(number) || extra.length > 0 || !flags.switches.has("squash") || !SHA.test(head)) return `マージの形が違う（${MERGE_FORM}）`;
  if (flags.values.get("email") !== github.commitEmail) return `マージに --author-email ${github.commitEmail} を付ける。無いと主のメールが名義に出る`;

  const repo = flags.values.get("repo") ?? "";
  const wrong = ownedRepo(flags.values.get("repo"), github);
  if (wrong) return wrong;
  const approved = approvals.head(repo, Number(number));
  if (!approved && approvals.problem) return `${approvals.problem}。verifier にもう一度だけ検証を頼み、それでも同じなら ${github.owner} に返す`;
  if (!approved) return `${repo}#${number} に verifier の合格の控えが無い。verifier に検証を頼む`;
  if (approved !== head) return `verifier が合格にした head は ${approved} で、${head} ではない`;

  const facts = await writableRepo(repo, world);
  if (typeof facts === "string") return facts;
  const pr = await world.pr(repo, Number(number));
  if (pr.state !== "OPEN") return `${repo}#${number} は ${pr.state}`;
  if (pr.isDraft) return `${repo}#${number} は下書き`;
  if (pr.author.toLowerCase() !== github.owner.toLowerCase() || pr.crossRepository) return `${repo}#${number} は ${github.owner} の PR ではない`;
  if (pr.base !== facts.defaultBranch) return `${repo}#${number} の base が ${facts.defaultBranch} ではない`;
  if (pr.head !== approved) return `合格の後に head が ${pr.head} へ動いた。もう一度 verifier に検証を頼む`;
  for (const issue of pr.closes) {
    const { author } = await world.view("issue", issue.repo, String(issue.number), ["author"]);
    if (!isTrusted(author, github)) return `${repo}#${number} は、${github.owner} でない人の issue（${issue.repo}#${issue.number}）を閉じる PR。PR はこのまま残し、マージは持ち主がする`;
  }
  if (github.ownRepos.includes(repo.toLowerCase())) {
    const outside = await ownRepoMergeViolation(repo, Number(number), pr, world);
    if (outside) return outside;
  }
  const waiting = pr.checks.filter((check) => check.state !== "passed");
  if (waiting.length > 0) return `CI が通っていない（${waiting.map((check) => `${check.name}: ${check.state}`).join("、")}）`;
  return undefined;
}

const SECRET_FILE = /(^|\/)(\.env(?!\.(example|sample|template)$)(\.[^/]*)?|\.dev\.vars|id_(rsa|dsa|ecdsa|ed25519)|[^/]+\.(pem|p8|p12|key|jks|keystore))$/i;
const SECRET_TEXT = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_\w{20,}|\bsk-[\w-]{20,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[\w-]{35}|\bxox[abprs]-[\w-]{10,}/;
const REFERENCE = /(?<![\w.-])([\w-]+\/[\w.-]+)#\d+|github\.com\/([\w-]+\/[\w.-]+)\/(?:issues|pull)\/\d+/gi;

function secretIn(files: string[], text: string): string | undefined {
  const file = files.find((path) => SECRET_FILE.test(path));
  if (file) return `${file} は鍵か環境変数のファイル`;
  return SECRET_TEXT.test(text) ? "鍵の形の文字列がある" : undefined;
}

export async function publicLeak(files: string[], text: string, world: World): Promise<string | undefined> {
  const secret = secretIn(files, text);
  if (secret) return secret;
  if (world.github.privatePatterns.some((pattern) => pattern.test(text))) return "設定の privatePatterns に当たる文字列がある";
  const repos = new Set([...text.matchAll(REFERENCE)].map((match) => match[1] ?? match[2]!).filter((repo) => ownedName(repo, world.github) !== undefined));
  for (const repo of repos) {
    if ((await world.repo(repo))?.visibility !== "PUBLIC") return `private の ${repo} の番号がある`;
  }
  return undefined;
}

const GITHUB_URL = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;

type Push = { dir: string; remote: string; branches: string[] };

function pushesOf(command: string, cwd: string, home: string): Push[] | string {
  const commands = looseCommands(command);
  const pushes: Push[] = [];
  let dir: string | undefined = cwd;
  let rewires = /\bGIT_\w+=/.test(command);
  const move = (path: string) => {
    const full = path.replace(/^~(?=$|\/)/, home);
    if (/[$`*?]/.test(path) || (dir === undefined && !isAbsolute(full))) dir = undefined;
    else dir = resolve(dir ?? "/", full);
  };
  for (const [path = "", ...args] of commands) {
    const name = path.split("/").at(-1);
    if (name === "pushd" || name === "popd") rewires = true;
    if (name === "cd") move(args[0] ?? home);
    if (name !== "git") continue;
    const before: string | undefined = dir;
    let i = 0;
    let configured = false;
    for (; i < args.length && args[i]!.startsWith("-"); i++) {
      if (args[i] === "-C") move(args[++i] ?? "");
      else if (args[i] !== "--no-pager") {
        configured = true;
        if (args[i] === "-c") i++;
      }
    }
    const sub = args[i];
    if (sub === "remote" || sub === "config") rewires = true;
    if (sub === "push") {
      if (dir === undefined) return "push するディレクトリを読めない。パスをそのまま書く";
      if (configured) return "git push の前に、-C のほかの指定を付けない";
      const [remote = "", ...branches] = args.slice(i + 1).filter((arg) => !arg.startsWith("-"));
      pushes.push({ dir, remote, branches });
    }
    dir = before;
  }
  if (pushes.length > 0 && rewires) return "push と同じコマンドで、git の設定や環境変数を変えない";
  return pushes;
}

export async function pushViolation(command: string, cwd: string, world: World): Promise<string | undefined> {
  const pushes = pushesOf(command, cwd, world.home);
  if (typeof pushes === "string") return pushes;
  if (pushes.length > 0 && (!world.github.owner || !world.github.commitEmail)) return NO_OWNER;
  for (const { dir, remote, branches } of pushes) {
    if (!/^[\w-]+$/.test(remote)) return "push 先は origin のような remote の名前で書く";
    const urls = await world.pushUrls(dir, remote);
    if (urls.length === 0) return `${dir} の ${remote} の宛先を読めない。worktree を用意してから push する`;
    for (const url of urls) {
      const repo = GITHUB_URL.exec(url)?.[1];
      if (!repo) return `push 先の ${url} は ${world.github.owner} の GitHub の repo ではない`;
      const facts = await writableRepo(repo, world);
      if (typeof facts === "string") return `push 先の ${facts}`;
      if (branches.some((branch) => branch.replace(/^refs\/heads\//, "") === facts.defaultBranch)) return `${facts.defaultBranch} は ${repo} の既定のブランチ。直接 push しない`;
      if (facts.visibility === "PRIVATE") continue;

      const parsed = parseSimpleCommands(command);
      const alone = "segments" in parsed && parsed.segments.filter(([name]) => name !== "cd").length === 1;
      if (!alone) return `${repo} は public。出す中身を確かめてから通すので、push だけを単独のコマンドで打つ`;
      for (const branch of branches) {
        const outgoing = await world.outgoing(dir, remote, branch);
        const exposed = outgoing.emails.find((email) => !/(^|@)(users\.)?noreply\.github\.com$|^noreply@github\.com$/i.test(email));
        if (exposed) return `${repo} は public で、コミットの名義に ${exposed} が出る。git -c user.email=${world.github.commitEmail} commit --amend --reset-author --no-edit で直す`;
        const leak = await publicLeak(outgoing.files, outgoing.text, world);
        if (leak) return `${repo} は public で、出すコミットに ${leak}`;
      }
    }
  }
  return undefined;
}

const GH_POSTS = new Set(["pr create", "pr edit", "pr comment", "issue create", "issue edit", "issue comment"]);
const POST_VALUES = Object.fromEntries(
  Object.entries({
    repo: ["-R", "--repo"],
    title: ["-t", "--title"],
    body: ["-b", "--body"],
    file: ["-F", "--body-file"],
    head: ["-H", "--head"],
    base: ["-B", "--base"],
    assignee: ["-a", "--assignee", "--add-assignee"],
    label: ["-l", "--label", "--add-label"],
    removedLabel: ["--remove-label"],
    removedAssignee: ["--remove-assignee"],
    milestone: ["-m", "--milestone"],
  }).flatMap(([key, names]) => names.map((name) => [name, key])),
);
const POST_SWITCHES = { "-d": "draft", "--draft": "draft", "-f": "fill", "--fill": "fill", "--fill-first": "fill", "--edit-last": "last" };

export async function postViolation(command: string, cwd: string, world: World): Promise<string | undefined> {
  for (const [path = "", ...args] of looseCommands(command)) {
    if (path.split("/").at(-1) !== "gh") continue;
    const verb = `${args[0]} ${args[1]}`;
    if (!GH_POSTS.has(verb)) continue;
    const flags = readFlags(args.slice(2), POST_VALUES, POST_SWITCHES);
    if (typeof flags === "string") return `gh ${verb} に ${flags}`;
    if (flags.rest.some((arg) => !/^\d+$/.test(arg))) return `gh ${verb} の対象は番号で書く`;
    if (flags.values.get("head")?.includes(":")) return "PR の head は同じ repo のブランチにする";
    const repo = flags.values.get("repo");
    const wrong = ownedRepo(repo, world.github);
    if (wrong) return wrong;
    const facts = await writableRepo(repo!, world);
    if (typeof facts === "string") return facts;
    if (facts.visibility === "PRIVATE") continue;

    const plain = singleGh(command, args[0]!, args[1]!);
    if (!plain) return `${repo} は public。本文を確かめてから通すので、gh ${verb} だけを、変数を使わない単独のコマンドで打つ`;
    const plainFlags = readFlags(plain, POST_VALUES, POST_SWITCHES);
    if (typeof plainFlags === "string") return `gh ${verb} に ${plainFlags}`;
    const texts = [...plainFlags.values.values()];
    const file = plainFlags.values.get("file");
    if (file !== undefined) {
      const full = resolve(cwd, file.replace(/^~(?=\/)/, world.home));
      if (file === "-" || !world.exists(full)) return `${repo} は public で、本文のファイル ${file} を読めない。先に書いておく`;
      texts.push(world.read(full));
    }
    const leak = await publicLeak([], texts.join("\n"), world);
    if (leak) return `${repo} は public で、題か本文に ${leak}`;
  }
  return undefined;
}

export async function createViolation(command: string, cwd: string, place: string, world: World): Promise<string | undefined> {
  const { owner, commitEmail } = world.github;
  if (!owner || !commitEmail) return NO_OWNER;
  const form = `gh repo create ${owner}/<名前> --private --source ${place}/<呼び出しのID>/<名前> --push`;
  const args = singleGh(command, "repo", "create");
  if (!args) return `repo を作るのは単独のコマンドで打つ（${form}）`;
  const flags = readFlags(
    args,
    { "--source": "source", "-s": "source", "--remote": "remote", "-r": "remote", "--description": "description", "-d": "description" },
    { "--private": "private", "--push": "push" },
  );
  if (typeof flags === "string") return `repo の作成で ${flags}（${form}）`;
  const [repo = "", ...extra] = flags.rest;
  const name = ownedName(repo, world.github);
  const source = flags.values.get("source");
  if (!name || extra.length > 0) return `作れるのは ${owner}/<名前> の repo を1つずつ（${form}）`;
  if (!flags.switches.has("private")) return "新しい repo は private だけ。--private を付ける";
  if (!source || !flags.switches.has("push")) return `repo の作成の形が違う（${form}）`;

  const dir = resolve(cwd, source.replace(/^~(?=\/)/, world.home));
  if (!isInside(place, dir, cwd)) return `最初のコミットは ${place}/ の下で作る`;
  const taken = join(world.projectsDir, name);
  if (world.exists(taken)) return `${taken} が既にある。別の名前にする`;
  if (await world.repo(repo)) return `${repo} が GitHub に既にある。別の名前にする`;

  const seed = await world.seed(dir);
  if (!isInside(dir, seed.root, cwd)) return `${dir} は git の repo の根ではない`;
  if (seed.branch !== "main" || seed.commits !== 1) return `main に置けるのは最初のコミット1つだけ（いまは ${seed.branch} に ${seed.commits} つ）。残りは PR で足す`;
  if (seed.dirty) return "コミットしていない変更がある";
  if (seed.remotes > 0) return "もう remote がある";
  const secret = secretIn(seed.files, seed.text);
  return secret ? `最初のコミットに ${secret}` : undefined;
}

function deny(reason: string) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse" as const,
      permissionDecision: "deny" as const,
      permissionDecisionReason: `CoS の決まりで止めた: ${reason}。形を直せと書いてあるとき以外は、別の書き方で回避せず、できなかったこととして報告する`,
    },
  };
}

export function guardAuthority(policy: Policy, space: string, approvals: Approvals, world: World): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash") return {};
    const command = String((input.tool_input as { command?: unknown }).command ?? "");
    const bot = input.agent_type;
    try {
      let reason: string | undefined;
      if (triesMerge(command)) {
        reason = policy.is(bot, "manage") ? await mergeViolation(command, approvals, world) : `マージするのは ${policy.nameOf("manage")} だけ。${bot ?? "この bot"} はマージしない`;
      } else if (policy.is(bot, "implement")) {
        const creates = looseCommands(command).some(([path = "", ...args]) => path.split("/").at(-1) === "gh" && operands(args).slice(0, 2).join(" ") === "repo create");
        reason = creates
          ? await createViolation(command, input.cwd, join(workRoot(space), bot!), world)
          : ((await pushViolation(command, input.cwd, world)) ?? (await postViolation(command, input.cwd, world)));
      }
      return reason ? deny(reason) : {};
    } catch (error) {
      return deny(`通してよいかを確かめられなかった（${String(error).slice(0, 200)}）`);
    }
  };
}

export function recordVerdict(policy: Policy, approvals: Approvals): HookCallback {
  return async (input) => {
    if (input.hook_event_name === "SubagentStop" && policy.is(input.agent_type, "verify")) approvals.record(input.last_assistant_message ?? "");
    return {};
  };
}

async function run(cmd: string[]): Promise<{ out: string; err: string; code: number }> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", timeout: 25_000 });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

async function output(cmd: string[]): Promise<string> {
  const { out, err, code } = await run(cmd);
  if (code !== 0) throw new Error(`${cmd.slice(0, 5).join(" ")} が失敗した: ${err.trim().slice(0, 160)}`);
  return out;
}

const lines = (text: string) => text.split("\n").filter((line) => line !== "");

type RollupItem = { name?: string; context?: string; status?: string; conclusion?: string; state?: string };

export function checkOf(item: RollupItem): Check {
  const name = item.name ?? item.context ?? "?";
  if (item.state !== undefined) return { name, state: item.state === "SUCCESS" ? "passed" : /^(PENDING|EXPECTED)$/.test(item.state) ? "pending" : "failed" };
  if (item.status !== "COMPLETED") return { name, state: "pending" };
  return { name, state: /^(SUCCESS|NEUTRAL|SKIPPED)$/.test(item.conclusion ?? "") ? "passed" : "failed" };
}

const threadJson = async (kind: Thread, repo: string, selector: string, fields: string[]) =>
  JSON.parse(await output(["gh", kind, "view", selector, "-R", repo, "--json", [...new Set(fields)].join(",")])) as Record<string, unknown>;

export function isTrusted(author: unknown, { trusted }: Github): boolean {
  const login = (author as { login?: unknown } | null | undefined)?.login;
  return typeof login === "string" && trusted.includes(login.toLowerCase());
}

export const realWorld = ({ github, projectsDir }: Pick<Config, "github" | "projectsDir">): World => ({
  github,
  projectsDir,
  home: homedir(),
  view: threadJson,
  authors: async (kind, repo) => {
    const items = JSON.parse(await output(["gh", kind, "list", "-R", repo, "--state", "all", "--limit", "1000", "--json", "author"])) as { author: { login?: string } | null }[];
    return [...new Set(items.map((item) => item.author?.login ?? ""))];
  },
  exists: existsSync,
  read: (path) => readFileSync(path, "utf8"),
  repo: async (repo) => {
    const { out, err, code } = await run(["gh", "repo", "view", repo, "--json", "nameWithOwner,visibility,isFork,defaultBranchRef"]);
    if (code !== 0) {
      if (/Could not resolve to a Repository/i.test(err)) return undefined;
      throw new Error(`gh repo view ${repo} が失敗した: ${err.trim().slice(0, 160)}`);
    }
    const facts = JSON.parse(out) as { nameWithOwner: string; visibility: Visibility; isFork: boolean; defaultBranchRef: { name: string } | null };
    return { nameWithOwner: facts.nameWithOwner, visibility: facts.visibility, isFork: facts.isFork, defaultBranch: facts.defaultBranchRef?.name || "main" };
  },
  pr: async (repo, number) => {
    const fields = "state,isDraft,author,isCrossRepository,baseRefName,headRefOid,statusCheckRollup,changedFiles,closingIssuesReferences";
    const pr = JSON.parse(await output(["gh", "pr", "view", String(number), "-R", repo, "--json", fields])) as {
      state: string;
      isDraft: boolean;
      author: { login: string };
      isCrossRepository: boolean;
      baseRefName: string;
      headRefOid: string;
      statusCheckRollup: RollupItem[] | null;
      changedFiles: number;
      closingIssuesReferences: { number: number; repository: { name: string; owner: { login: string } } }[] | null;
    };
    return {
      state: pr.state,
      isDraft: pr.isDraft,
      author: pr.author.login,
      crossRepository: pr.isCrossRepository,
      base: pr.baseRefName,
      head: pr.headRefOid,
      checks: (pr.statusCheckRollup ?? []).map(checkOf),
      changedFiles: pr.changedFiles,
      closes: (pr.closingIssuesReferences ?? []).map(({ number: issue, repository }) => ({ repo: `${repository.owner.login}/${repository.name}`, number: issue })),
    };
  },
  files: async (repo, number) => {
    const pages = JSON.parse(await output(["gh", "api", "--paginate", "--slurp", `repos/${repo}/pulls/${number}/files?per_page=100`])) as { filename: string; previous_filename?: string }[][];
    return pages.flat().map((file) => ({ path: file.filename, previousPath: file.previous_filename }));
  },
  pushUrls: async (dir, remote) => {
    const { out, code } = await run(["git", "-C", dir, "remote", "get-url", "--push", "--all", remote]);
    return code === 0 ? lines(out) : [];
  },
  outgoing: async (dir, remote, branch) => {
    const log = (...args: string[]) => output(["git", "-C", dir, "log", "--no-ext-diff", "--no-textconv", ...args, branch, "--not", `--remotes=${remote}`, "--"]);
    const [emails, files, messages, patch] = await Promise.all([
      log("--format=%ae%n%ce"),
      log("--format=", "--name-only", "--diff-filter=d", "--cc"),
      log("--format=%an%n%B"),
      log("--format=", "-p", "--cc", "--text"),
    ]);
    const added = lines(patch).filter((line) => /^ *\+/.test(line)).join("\n");
    return { emails: [...new Set(lines(emails))], files: lines(files), text: `${branch}\n${messages}\n${added}` };
  },
  seed: async (dir) => {
    const git = (...args: string[]) => output(["git", "-C", dir, ...args]);
    const [root, branch, commits, status, remotes, files, text] = await Promise.all([
      git("rev-parse", "--show-toplevel"),
      git("rev-parse", "--abbrev-ref", "HEAD"),
      git("rev-list", "--count", "HEAD"),
      git("status", "--porcelain"),
      git("remote"),
      git("ls-tree", "-r", "--name-only", "HEAD"),
      git("show", "--text", "--no-ext-diff", "--no-textconv", "HEAD"),
    ]);
    return {
      root: realpathSync(root.trim()),
      branch: branch.trim(),
      commits: Number(commits),
      dirty: status !== "",
      remotes: lines(remotes).length,
      files: lines(files),
      text,
    };
  },
});
