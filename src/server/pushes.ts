import { isAbsolute, resolve } from "node:path";
import { looseCommands, parseSimpleCommands, programOf } from "./commands.ts";
import { publicLeak } from "./leaks.ts";
import { NO_OWNER, pushableRepo } from "./owners.ts";
import type { RepoFacts, World } from "./world.ts";

const GITHUB_URL = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;

type Push = { dir: string; remote: string; branches: string[]; flags: string[] };

// fork への push で付けてよい指定。ほかは、強制、削除、まとめて送る指定になりうる。
const FORK_PUSH_FLAGS = /^(-u|--set-upstream|-q|--quiet|-v|--verbose|-n|--dry-run|--porcelain)$/;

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
    const name = programOf(path);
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
      if (dir === undefined) return "push するディレクトリを読み取れません。パスをそのまま書いてください（形を直す: git -C <worktree の絶対パス> push -u origin <ブランチ>）";
      if (configured) return "git push の前には、-C 以外の指定を付けないでください（形を直す: -c などの指定を外して、git -C <worktree の絶対パス> push -u origin <ブランチ> だけを単独で打つ）";
      const rest = args.slice(i + 1);
      const [remote = "", ...branches] = rest.filter((arg) => !arg.startsWith("-"));
      pushes.push({ dir, remote, branches, flags: rest.filter((arg) => arg.startsWith("-")) });
    }
    dir = before;
  }
  if (pushes.length > 0 && rewires) return "push と同じコマンドで、git の設定や環境変数を変えないでください（形を直す: 設定と環境変数の変更はやめ、commit と push は別のコマンドにして、push は git -C <worktree の絶対パス> push -u origin <ブランチ> だけを単独で打つ）";
  return pushes;
}

async function exposedBy({ dir, remote, branches }: Push, repo: string, known: string[], world: World): Promise<string | undefined> {
  for (const branch of branches) {
    const outgoing = await world.outgoing(dir, remote, branch, known);
    const exposed = outgoing.emails.find((email) => !/(^|@)(users\.)?noreply\.github\.com$|^noreply@github\.com$/i.test(email));
    if (exposed && known.length > 0) return `${repo} は public で、コミットの名義に ${exposed} が出ます。上流の他人のコミットなら、書き換えずに git -C ${dir} fetch ${known[0]} をしてから打ち直してください。自分のコミットなら、git -c user.email=${world.github.commitEmail} を付けて直してください（形を直す: 直してから、push だけを単独で打ち直す）`;
    if (exposed) return `${repo} は public で、コミットの名義に ${exposed} が出ます。git -c user.email=${world.github.commitEmail} commit --amend --reset-author --no-edit で直してください（形を直す: 直してから、push だけを単独で打ち直す）`;
    const leak = await publicLeak(outgoing.files, outgoing.text, world);
    if (leak) return `${repo} は public です。push するコミットを確認したところ、${leak}`;
  }
  return undefined;
}

function isAlone(command: string): boolean {
  const parsed = parseSimpleCommands(command);
  return "segments" in parsed && parsed.segments.filter(([name]) => name !== "cd").length === 1;
}

function forkPushViolation({ branches, flags }: Push, repo: string, defaultBranch: string): string | undefined {
  const form = "git -C <worktree の絶対パス> push -u origin <ブランチ>";
  const odd = flags.find((flag) => !FORK_PUSH_FLAGS.test(flag));
  if (odd) return `${repo} は fork なので、git push に ${odd} は付けられません（形を直す: ${form}）`;
  if (branches.length === 0 || branches.some((branch) => branch === "HEAD" || !/^[\w./-]+$/.test(branch))) return `${repo} は fork なので、push するブランチの名前をそのまま書いてください（形を直す: ${form}）`;
  if (branches.some((branch) => branch.replace(/^(refs\/)?(heads\/)?/, "") === defaultBranch)) return `${defaultBranch} は ${repo} の既定のブランチです。直接は push できません`;
  return undefined;
}

// fork の既定のブランチが古いと、上流の他人のコミットが出る分に数えられるので、fork の親を指す remote の分を除く。
async function parentRemotes({ dir }: Push, facts: RepoFacts, world: World): Promise<string[]> {
  const remotes = (await world.remotes?.(dir)) ?? [];
  return remotes.filter(({ url }) => GITHUB_URL.exec(url)?.[1]?.toLowerCase() === facts.parent?.toLowerCase()).map(({ name }) => name);
}

async function targetViolation(url: string, push: Push, command: string, world: World): Promise<string | undefined> {
  const repo = GITHUB_URL.exec(url)?.[1];
  if (!repo) return `push 先の ${url} は ${world.github.owner} の GitHub のリポジトリではありません`;
  const facts = await pushableRepo(repo, world);
  if (typeof facts === "string") return `push 先の ${facts}`;
  const forked = facts.isFork ? forkPushViolation(push, repo, facts.defaultBranch) : undefined;
  if (forked) return forked;
  if (push.branches.some((branch) => branch.replace(/^refs\/heads\//, "") === facts.defaultBranch)) return `${facts.defaultBranch} は ${repo} の既定のブランチです。直接は push できません`;
  if (facts.visibility === "PRIVATE") return undefined;
  if (!isAlone(command)) return `${repo} は public です。push する内容を確認してから通すので、push だけを単独のコマンドで実行してください（形を直す: git -C <worktree の絶対パス> push -u origin <ブランチ>）`;
  if (!facts.isFork) return exposedBy(push, repo, [], world);
  const known = await parentRemotes(push, facts, world);
  if (known.length === 0) return `${push.dir} に、上流の ${facts.parent} を指す remote がありません。上流の分を除いて確認できないので、先に git -C ${push.dir} remote add upstream https://github.com/${facts.parent}.git と git -C ${push.dir} fetch upstream を、それぞれ打ってください（形を直す: その後で push だけを単独で打ち直す）`;
  return exposedBy(push, repo, known, world);
}

export async function pushViolation(command: string, cwd: string, world: World): Promise<string | undefined> {
  const pushes = pushesOf(command, cwd, world.home);
  if (typeof pushes === "string") return pushes;
  if (pushes.length > 0 && (!world.github.owner || !world.github.commitEmail)) return NO_OWNER;
  for (const push of pushes) {
    if (!/^[\w-]+$/.test(push.remote)) return "push 先は origin のような remote の名前で書いてください（形を直す: git -C <worktree の絶対パス> push -u origin <ブランチ>）";
    const urls = await world.pushUrls(push.dir, push.remote);
    if (urls.length === 0) return `${push.dir} の ${push.remote} の宛先を読み込めません。worktree を用意してから push してください（形を直す）`;
    for (const url of urls) {
      const reason = await targetViolation(url, push, command, world);
      if (reason) return reason;
    }
  }
  return undefined;
}
