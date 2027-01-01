import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { approvalsDir } from "./approvals.ts";
import { looseCommands, programOf } from "./commands.ts";
import { guardDir } from "./execguard/install.ts";
import { confineScript, INSTRUCTION_FILES, MEMORIES, modelChoiceFile, providersDir, settingsBackupDir, settingsDraftPrefix, type Places } from "./guard.ts";
import { realOrSelf } from "./paths.ts";
import { projectsDir } from "./transcript.ts";
import { updateDir } from "./updatefiles.ts";
import { runningDir } from "./workplace.ts";

const NAMES = "claude(\\.local)?\\.md|agents\\.md|\\.mcp\\.json|\\.claude|execguard|providers([^.a-z_-]|$)";
const SANDBOX = "/usr/bin/sandbox-exec";
export const CHECK = "cos-confine-check";

const SCRIPT = `#!/bin/bash
if [ "$1" = ${CHECK} ]; then
  : > "$COS_CONFINE_MARK"
  exit
fi
shell=\${CLAUDE_CODE_SHELL:-/bin/zsh}
printf '%s' "\${1//\\/.claude\\/shell-snapshots\\//}" | /usr/bin/grep -qiE "$COS_CONFINE_NAMES"
[ $? -eq 1 ] && exec "$shell" -c "$1"
# Chrome は、包みの中では自分の sandbox を作れずに落ちる。
export AGENT_BROWSER_ARGS="\${AGENT_BROWSER_ARGS:+$AGENT_BROWSER_ARGS,}--no-sandbox,--mute-audio"
exec ${SANDBOX} -p "$COS_CONFINE_PROFILE" "$shell" -c "$1"
`;

// 実行権のあるファイルをリポジトリに置くと、自動の更新が止まるので、置き場に書き出す。
export function installConfine(home: string): void {
  const path = confineScript(home);
  if (existsSync(path) && readFileSync(path, "utf8") === SCRIPT) return;
  mkdirSync(home, { recursive: true });
  const draft = `${path}.${crypto.randomUUID()}`;
  writeFileSync(draft, SCRIPT, { mode: 0o755 });
  renameSync(draft, path);
}

// 包みの外で動いているプログラムに、ファイルを開かせられる道具。
const OUTSIDE = new Set(["agent-browser", "tmux", "screen", "docker", "podman", "ssh"]);

// macOS のファイル名は大文字と小文字を区別しないので、まだ無いファイルを別の綴りで作れる。
const pattern = (path: string) =>
  path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[a-z]/gi, (letter) => `[${letter.toLowerCase()}${letter.toUpperCase()}]`);
const quoted = (path: string) => JSON.stringify(path);
const under = (path: string, tail = "") => `(regex #"^${pattern(path)}${tail}(/|$)")`;

function linkTargets(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((name) => join(dir, name))
    .filter((path) => lstatSync(path).isSymbolicLink() && existsSync(path))
    .map((path) => realpathSync(path));
}

function ancestors(path: string): string[] {
  const parent = dirname(path);
  return parent === path ? [] : [path, ...ancestors(parent)];
}

export function confineProfile({ agentsRoot, home, space, settingsFile }: Places): string {
  const real = (path: string) => realOrSelf(resolve(path));
  const [root, base, work, records] = [agentsRoot, home, space, projectsDir()].map(real) as [string, string, string, string];
  const closed = [
    real(settingsFile), real(settingsBackupDir(home)), real(modelChoiceFile(home)), real(providersDir(home)), join(base, "confine.sh"), join(base, "conversations"), real(runningDir(home)), real(approvalsDir(home)), real(updateDir(home)), join(base, ".claude"),
    ...[base, work].flatMap((dir) => INSTRUCTION_FILES.flatMap((name) => [join(dir, name), real(join(dir, name))])),
    ...[base, work].map((dir) => join(dir, ".git")),
  ].map((path) => under(path));
  const except = (whole: string, ...open: string[]) => `(require-all ${whole} ${open.map((part) => `(require-not ${part})`).join(" ")})`;
  const instructions = join(work, ".claude");
  const git = join(root, ".git");
  const kept = [...new Set([root, base, work, instructions, records].flatMap(ancestors))];
  return [
    "(version 1)",
    "(allow default)",
    // ps は setuid なので、包みの中では起動できない。
    `(allow process-exec (with no-sandbox) (literal "/bin/ps"))`,
    // 包みの外でプログラムを起動させる道。
    "(deny job-creation lsopen appleevent-send)",
    `(deny file-read-data file-write* file-link file-clone ${[
      ...new Set(closed),
      `(regex #"^${pattern(settingsDraftPrefix(settingsFile))}")`,
      except(under(instructions), ...MEMORIES.map((name) => under(join(instructions, name)))),
      except(under(records), `(regex #"^${pattern(records)}/[^/]+/[^/]+/tool-results(/|$)")`),
      // worktree の git は本体の .git に書く。検証の証拠は本体の artifacts に置く。
      except(under(root), under(git), under(join(root, "artifacts")), under(join(root, "node_modules"))),
    ].join(" ")})`,
    `(deny file-write* ${[`(regex #"^${pattern(git)}/([iI][nN][dD][eE][xX]|[hH][eE][aA][dD]|[hH][oO][oO][kK][sS])([.]lock)?(/|$)")`, under(real(guardDir(home))), ...linkTargets(join(work, ".claude", "skills")).map((path) => under(path))].join(" ")})`,
    `(deny file-write-unlink ${kept.map((path) => `(literal ${quoted(path)})`).join(" ")})`,
  ].join("\n");
}

// 包みは名前で包むかを決めるので、引用符で名前を切った文は包まれない。
export function confinable(command: string): boolean {
  if (!new RegExp(NAMES, "i").test(command.replaceAll("/.claude/shell-snapshots/", ""))) return false;
  return looseCommands(command).every(([name = "", ...args]) => !OUTSIDE.has(programOf(name)) || (programOf(name) === "agent-browser" && args.at(-1) === "close"));
}

type Wrapping = { env: Record<string, string>; active: () => boolean };

// covers は、その文を包んで動かすと言えるか。
export type Confinement = { env: Record<string, string>; covers: (command: string) => boolean };

export function keyProfile({ home }: Places): string {
  const dir = realOrSelf(resolve(approvalsDir(home)));
  return [
    "(version 1)",
    "(allow default)",
    `(allow process-exec (with no-sandbox) (literal "/bin/ps"))`,
    `(deny file-read-data file-write* file-link file-clone ${under(dir)})`,
    `(deny file-write* ${under(realOrSelf(resolve(guardDir(home))))})`,
    `(deny file-write-unlink ${ancestors(dir).map((path) => `(literal ${quoted(path)})`).join(" ")})`,
  ].join("\n");
}

// Bash を sandbox-exec に通す。始まりの hook が包みを通ったと分かるまでは、効いていると扱わない。
function wrapping(places: Places, shell: string, names: string, profile: (places: Places) => string): Wrapping | undefined {
  if (process.platform !== "darwin" || !existsSync(SANDBOX) || !existsSync(confineScript(places.home))) return undefined;
  const mark = join(tmpdir(), `cos-confine-${crypto.randomUUID()}`);
  let seen = false;
  return {
    env: {
      CLAUDE_CODE_SHELL_PREFIX: confineScript(places.home),
      CLAUDE_CODE_SHELL: /\/(zsh|bash)$/.test(shell) ? shell : "/bin/zsh",
      COS_CONFINE_MARK: mark,
      COS_CONFINE_NAMES: names,
      COS_CONFINE_PROFILE: profile(places),
    },
    active: () => {
      if (!seen && existsSync(mark)) {
        seen = true;
        rmSync(mark, { force: true });
      }
      return seen;
    },
  };
}

export function confinement(places: Places, shell = process.env.SHELL ?? ""): Confinement | undefined {
  const wrap = wrapping(places, shell, NAMES, confineProfile);
  return wrap && { env: wrap.env, covers: (command) => wrap.active() && confinable(command) };
}

export function keyConfinement(places: Places, shell = process.env.SHELL ?? "") {
  return wrapping(places, shell, "^", keyProfile);
}
