import { isAbsolute, resolve } from "node:path";
import { looseCommands, parseSimpleCommands, programOf, withoutMergedOutput } from "./commands.ts";
import { publicLeak } from "./leaks.ts";
import { NO_OWNER, writableRepo } from "./owners.ts";
import { judging, Unreadable } from "./pushlook.ts";
import { reachesDefault, unverified } from "./pushrefs.ts";
import type { Outgoing, World } from "./world.ts";

const GITHUB_URL = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;

const PLAIN_FLAGS = new Set(["-u", "--set-upstream", "-q", "--quiet", "-v", "--verbose", "--porcelain", "--progress"]);

// settled は、push の前に、ref や設定を変えうるコマンドが無いこと。
type Push = { dir: string; remote: string; branches: string[]; plain: boolean; settled: boolean };

const READS = new Set(["status", "log", "diff", "show", "rev-parse"]);
// HEAD の指す先、ref の名前、設定を変えない書き込み。ファイルへ書ける書き方を含む文では数えない。
const KEEPS_NAMES = new Set(["add", "commit"]);

function pushesOf(given: string, cwd: string, home: string): Push[] | string {
  const command = withoutMergedOutput(given);
  const commands = looseCommands(command);
  const simple = !("unreadable" in parseSimpleCommands(command));
  const pushes: Push[] = [];
  let dir: string | undefined = cwd;
  let rewires = /\bGIT_\w+=/.test(command);
  // HOME などを変えると、git が読む設定が、ここで読む設定と違う。
  let settled = !/\b(HOME|XDG_CONFIG_HOME)=/.test(command);
  const move = (path: string) => {
    const full = path.replace(/^~(?=$|\/)/, home);
    if (/[$`*?]/.test(path) || (dir === undefined && !isAbsolute(full))) dir = undefined;
    else dir = resolve(dir ?? "/", full);
  };
  for (const [path = "", ...args] of commands) {
    const name = programOf(path);
    if (name === "pushd" || name === "popd") rewires = true;
    if (name === "cd") move(args[0] ?? home);
    if (name !== "git") {
      if (name !== "cd") settled = false;
      continue;
    }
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
      if (dir === undefined) return "push するディレクトリを読み取れません。パスをそのまま書いてください（形を直す: git -C <worktree の絶対パス> push -u origin <ブランチ>）";
      if (configured) return "git push の前には、-C 以外の指定を付けないでください（形を直す: -c などの指定を外して、git -C <worktree の絶対パス> push -u origin <ブランチ> だけを単独で打つ）";
      const rest = args.slice(i + 1);
      const [remote = "", ...branches] = rest.filter((arg) => !arg.startsWith("-"));
      const plain = branches.length > 0 && rest.every((arg) => !arg.startsWith("-") || PLAIN_FLAGS.has(arg));
      pushes.push({ dir, remote, branches, plain, settled });
    }
    if (!READS.has(sub ?? "") && !(simple && KEEPS_NAMES.has(sub ?? ""))) settled = false;
    dir = before;
  }
  // looseCommands は波括弧で語を切るので、シェルが展開した後の引数を読めない。
  if (pushes.length > 0 && /\bpush\b[^;&|\n]*\{[^{}\s]*(,|\.\.)[^{}\s]*\}/.test(command)) return "push の引数に波括弧の展開があり、送る先を読み取れません。ブランチの名前を書いてください（形を直す: git -C <worktree の絶対パス> push -u origin <ブランチ>）";
  if (pushes.length > 0 && rewires) return "push と同じコマンドで、git の設定や環境変数を変えないでください（形を直す: 設定と環境変数の変更はやめ、commit と push は別のコマンドにして、push は git -C <worktree の絶対パス> push -u origin <ブランチ> だけを単独で打つ）";
  return pushes;
}

export async function outgoingViolation(repo: string, outgoing: Outgoing, world: World, open = "public です"): Promise<string | undefined> {
  const exposed = outgoing.emails.find((email) => !/(^|@)(users\.)?noreply\.github\.com$|^noreply@github\.com$/i.test(email));
  if (exposed) return `${repo} は ${open}。コミットの名義に ${exposed} が出ます。git -c user.email=${world.github.commitEmail} commit --amend --reset-author --no-edit で直してください（形を直す: 直してから、push だけを単独で打ち直す）`;
  const leak = await publicLeak(outgoing.files, outgoing.text, world);
  return leak ? `${repo} は ${open}。push するコミットを確認したところ、${leak}` : undefined;
}

async function exposedBy({ dir, remote, branches }: Push, repo: string, open: string, world: World): Promise<string | undefined> {
  for (const branch of branches) {
    const reason = await outgoingViolation(repo, await world.outgoing(dir, remote, branch), world, open);
    if (reason) return reason;
  }
  return undefined;
}

function isAlone(command: string): boolean {
  const parsed = parseSimpleCommands(command);
  return "segments" in parsed && parsed.segments.filter(([name]) => name !== "cd").length === 1;
}

async function targetViolation(url: string, push: Push, command: string, judged: ReturnType<typeof judging>): Promise<string | undefined> {
  const world = judged.target;
  const repo = GITHUB_URL.exec(url)?.[1];
  if (!repo) return `push 先の ${url} は ${world.github.owner} の GitHub のリポジトリではありません`;
  const facts = await writableRepo(repo, world);
  if (typeof facts === "string") return `push 先の ${facts}`;
  const reach = await reachesDefault(push, facts.defaultBranch, world);
  if (reach === "default") return `${facts.defaultBranch} は ${repo} の既定のブランチです。直接は push できません`;
  if (reach) return `${repo} の push 先を、この書き方と git の設定からは読み取れません。ブランチの名前を書いてください（形を直す: git -C <worktree の絶対パス> push -u origin <ブランチ> だけを単独で打つ）`;
  const open = judged.assumed(repo) ? "公開範囲を調べられないので public とみなします" : "public です";
  if (judged.fellBack(repo)) {
    const state = judged.assumed(repo) ? open : "GraphQL で調べられないので、送り方を絞ります";
    if (!push.plain) return `${repo} は ${state}。送る中身を確かめられるように、git push -u origin <ブランチ> の形で打ってください`;
    const why = await unverified(push, world);
    if (why) return `${repo} は ${state}。${why}。送れるのはローカルのブランチの名前だけです（形を直す: git -C <worktree の絶対パス> push -u origin <ブランチ> だけを単独で打つ）`;
  }
  if (facts.visibility === "PRIVATE") return undefined;
  if (!isAlone(command)) return `${repo} は ${open}。push する内容を確認してから通すので、push だけを単独のコマンドで実行してください（形を直す: git -C <worktree の絶対パス> push -u origin <ブランチ>）`;
  return exposedBy(push, repo, open, judged.references);
}

export async function pushViolation(command: string, cwd: string, world: World): Promise<string | undefined> {
  const pushes = pushesOf(command, cwd, world.home);
  if (typeof pushes === "string") return pushes;
  if (pushes.length > 0 && (!world.github.owner || !world.github.commitEmail)) return NO_OWNER;
  const judged = judging(world);
  for (const push of pushes) {
    if (!/^[\w-]+$/.test(push.remote)) return "push 先は origin のような remote の名前で書いてください（形を直す: git -C <worktree の絶対パス> push -u origin <ブランチ>）";
    const urls = await world.pushUrls(push.dir, push.remote);
    if (urls.length === 0) return `${push.dir} の ${push.remote} の宛先を読み込めません。worktree を用意してから push してください（形を直す）`;
    for (const url of urls) {
      try {
        const reason = await targetViolation(url, push, command, judged);
        if (reason) return reason;
      } catch (error) {
        if (error instanceof Unreadable) return error.message;
        throw error;
      }
    }
  }
  return undefined;
}
