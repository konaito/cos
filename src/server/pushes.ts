import { isAbsolute, resolve } from "node:path";
import { looseCommands, parseSimpleCommands, programOf } from "./commands.ts";
import { publicLeak } from "./leaks.ts";
import { NO_OWNER, writableRepo } from "./owners.ts";
import type { Outgoing, World } from "./world.ts";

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
      const [remote = "", ...branches] = args.slice(i + 1).filter((arg) => !arg.startsWith("-"));
      pushes.push({ dir, remote, branches });
    }
    dir = before;
  }
  if (pushes.length > 0 && rewires) return "push と同じコマンドで、git の設定や環境変数を変えないでください（形を直す: 設定と環境変数の変更はやめ、commit と push は別のコマンドにして、push は git -C <worktree の絶対パス> push -u origin <ブランチ> だけを単独で打つ）";
  return pushes;
}

export async function outgoingViolation(repo: string, outgoing: Outgoing, world: World): Promise<string | undefined> {
  const exposed = outgoing.emails.find((email) => !/(^|@)(users\.)?noreply\.github\.com$|^noreply@github\.com$/i.test(email));
  if (exposed) return `${repo} は public で、コミットの名義に ${exposed} が出ます。git -c user.email=${world.github.commitEmail} commit --amend --reset-author --no-edit で直してください（形を直す: 直してから、push だけを単独で打ち直す）`;
  const leak = await publicLeak(outgoing.files, outgoing.text, world);
  return leak ? `${repo} は public です。push するコミットを確認したところ、${leak}` : undefined;
}

async function exposedBy({ dir, remote, branches }: Push, repo: string, world: World): Promise<string | undefined> {
  for (const branch of branches) {
    const reason = await outgoingViolation(repo, await world.outgoing(dir, remote, branch), world);
    if (reason) return reason;
  }
  return undefined;
}

function isAlone(command: string): boolean {
  const parsed = parseSimpleCommands(command);
  return "segments" in parsed && parsed.segments.filter(([name]) => name !== "cd").length === 1;
}

async function targetViolation(url: string, push: Push, command: string, world: World): Promise<string | undefined> {
  const repo = GITHUB_URL.exec(url)?.[1];
  if (!repo) return `push 先の ${url} は ${world.github.owner} の GitHub のリポジトリではありません`;
  const facts = await writableRepo(repo, world);
  if (typeof facts === "string") return `push 先の ${facts}`;
  if (push.branches.some((branch) => branch.replace(/^refs\/heads\//, "") === facts.defaultBranch)) return `${facts.defaultBranch} は ${repo} の既定のブランチです。直接は push できません`;
  if (facts.visibility === "PRIVATE") return undefined;
  if (!isAlone(command)) return `${repo} は public です。push する内容を確認してから通すので、push だけを単独のコマンドで実行してください（形を直す: git -C <worktree の絶対パス> push -u origin <ブランチ>）`;
  return exposedBy(push, repo, world);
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
