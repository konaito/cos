import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { looseCommands, parseSimpleCommands } from "./commands.ts";
import { work } from "./stalls.ts";

export function realOrSelf(path: string): string {
  let current = path;
  const tail: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return path;
    tail.unshift(current.slice(parent.length + 1));
    current = parent;
  }
  return join(realpathSync(current), ...tail);
}

export function isInside(root: string, target: string, cwd: string): boolean {
  const resolvedRoot = realOrSelf(resolve(root));
  const resolvedTarget = realOrSelf(isAbsolute(target) ? target : resolve(cwd, target));
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + sep);
}

// 同じ物かは inode で見る。macOS は大文字と小文字を区別せず、/System/Volumes/Data という別名もある。
function idOf(path: string): string | undefined {
  try {
    const { dev, ino } = statSync(path);
    return `${dev}:${ino}`;
  } catch {
    return undefined;
  }
}

// inner が outer そのものか、その下か。まだ無い場所は、大文字小文字を無視した名前で比べる。
function under(outer: string, inner: string): boolean {
  const real = realOrSelf(resolve(inner));
  const wanted = realOrSelf(resolve(outer));
  const id = idOf(wanted);
  for (const start of [real, join("/System/Volumes/Data", real)]) {
    for (let current = start; ; current = dirname(current)) {
      if (current.toLowerCase() === wanted.toLowerCase() || (id !== undefined && idOf(current) === id)) return true;
      if (current === dirname(current)) break;
    }
  }
  return false;
}

const expandHome = (path: string) => path.replace(/^(~|\$HOME|\$\{HOME\})(?=$|\/)/, process.env.HOME ?? "~");

export const isKept = (dir: string, target: string, cwd: string) => under(dir, resolve(cwd, expandHome(target)));

const WILD = /[*?[{]/;

// Grep と Glob が dir の中を指すか。Grep は中身を出すので、dir のすぐ上（COS_HOME）を起点にした形も含める。
// それより上のフォルダは、ふだんの検索なので通す。fromAbove なら、それより上を起点にした Grep も含める。
export function searchReaches(dir: string, tool: "Grep" | "Glob", input: { path?: unknown; pattern?: unknown }, cwd: string, fromAbove = false): boolean {
  let base = resolve(cwd, expandHome(String(input.path ?? "")));
  if (tool === "Glob") {
    // Glob は pattern の側でも場所を指せる。ワイルドカードより前までを起点にする。
    const parts = expandHome(String(input.pattern ?? "")).split("/");
    const wild = parts.findIndex((part) => WILD.test(part));
    const fixed = wild === -1 ? parts : parts.slice(0, wild);
    if (fixed.length > 0) base = resolve(base, fixed.join("/") || "/");
  }
  if (under(dir, base)) return true;
  if (tool !== "Grep") return false;
  const home = dirname(dir);
  return fromAbove ? under(base, dir) : under(home, base) && under(base, home);
}

const PATH_END = /[\s"'`/;|&()<>]/;

export function mentionsPath(command: string, root: string, home = process.env.HOME ?? ""): boolean {
  const forms = new Set([resolve(root), realOrSelf(resolve(root))]);
  for (const form of [...forms]) {
    if (home === "" || !form.startsWith(home + sep)) continue;
    const rest = form.slice(home.length);
    for (const prefix of ["~", "$HOME", "${HOME}"]) forms.add(prefix + rest);
  }
  for (const form of forms) {
    for (let at = command.indexOf(form); at !== -1; at = command.indexOf(form, at + 1)) {
      const next = command[at + form.length];
      if (next === undefined || PATH_END.test(next)) return true;
    }
  }
  return false;
}

function movedDirs(command: string, cwd: string): string[] {
  const dirs = new Set<string>();
  for (const match of command.matchAll(/(?:\bcd|\s-C)\s+("([^"]+)"|'([^']+)'|(\S+))/g)) {
    const path = match[2] ?? match[3] ?? match[4]!;
    const expanded = path.replace(/^~(?=$|\/)/, process.env.HOME ?? "~");
    dirs.add(isAbsolute(expanded) ? expanded : resolve(cwd, expanded));
  }
  return [...dirs].filter((dir) => existsSync(dir));
}

export function candidateDirs(command: string, cwd: string): string[] {
  return [...new Set([cwd, ...movedDirs(command, cwd)])].filter((dir) => existsSync(dir));
}

const partsOf = (words: string[]) => words.flatMap((word) => [word, ...word.split(/[=<>,:]+/)]);

function hitIn(words: string[], dirs: Iterable<string>, wanted: (path: string) => boolean): string | undefined {
  const home = process.env.HOME ?? "";
  for (const word of new Set(words)) {
    const path = word.replace(/^(~|\$HOME|\$\{HOME\})(?=$|\/)/, home);
    if (path === "" || path.startsWith("-") || /[\s$`]/.test(path)) continue;
    for (const dir of isAbsolute(path) ? ["/"] : dirs) if (wanted(resolve(dir, path))) return resolve(dir, path);
  }
  return undefined;
}

// 相対パスと cd でたどった先も見る。変数やスクリプトの中のパスまでは見ない。
export function findPath(command: string, cwd: string, wanted: (path: string) => boolean): string | undefined {
  return hitIn(partsOf(looseCommands(command).flat()), new Set(candidateDirs(command, cwd)), wanted);
}

// 書いたとおりの場所にあると言えるフォルダだけを返す。symlink、.. 、大文字小文字の違う名前、別名の根は通さない。
function fixedDir(path: string): string | undefined {
  const dir = path.replace(/(?<=.)\/+$/, "");
  if (!isAbsolute(dir) || resolve(dir) !== dir || /[*?[\]]/.test(dir) || /^\/(\.vol|dev|system|volumes|network)(\/|$)/i.test(dir)) return undefined;
  let current: string = sep;
  try {
    for (const name of dir.split(sep).filter(Boolean)) {
      if (!readdirSync(current).includes(name)) return undefined;
      current = join(current, name);
      if (!lstatSync(current).isDirectory()) return undefined;
    }
  } catch {
    return undefined;
  }
  return dir;
}

// フォルダや symlink を作らず、差し替えず、居場所も移さないコマンドだけ。
const STAYS = new Set(["cat", "head", "tail", "wc", "ls", "grep", "pwd", "echo"]);
const GIT_STAYS = new Set(["add", "commit", "status", "diff", "log"]);
const UP = /(^|\/)\.\.(\/|$)/;

// git は、作業ツリーの根からもパスを解く。根は、設定や上のフォルダで決まるので、git に聞く。
function worktreeRoot(dir: string): string | undefined {
  try {
    const result = work("git-root", () => Bun.spawnSync(["git", "-C", dir, "rev-parse", "--show-toplevel"], { env: process.env, stdout: "pipe", stderr: "ignore", timeout: 5_000 }));
    const root = result.stdout.toString().replace(/\n$/, "");
    return result.exitCode === 0 && isAbsolute(root) ? root : undefined;
  } catch {
    return undefined;
  }
}

// コマンドごとの語と、相対パスの起点。起点が決まらない形が1つでもあれば undefined。
function located(command: string, cwd: string): { words: string[]; dirs: string[] }[] | undefined {
  const parsed = parseSimpleCommands(command);
  if ("unreadable" in parsed || parsed.operators.some((operator) => operator !== "&&")) return undefined;
  let here = cwd;
  const result: { words: string[]; dirs: string[] }[] = [];
  for (const [index, words] of parsed.segments.entries()) {
    const parts = partsOf(words);
    if (parts.some((part) => UP.test(part) || part.startsWith("~"))) return undefined;
    const [name = "", ...args] = words;
    let dir: string | undefined = here;
    let root: string | undefined;
    if (name === "cd") {
      dir = index === 0 && args.length === 1 ? fixedDir(args[0]!) : undefined;
      if (dir !== undefined) here = dir;
    } else if (name === "git") {
      const moved = args[0] === "-C";
      if (moved) dir = fixedDir(args[1] ?? "");
      const [sub = "", ...rest] = moved ? args.slice(2) : args;
      // --output は、起点と違う場所にファイルを書く。
      if (!GIT_STAYS.has(sub) || rest.some((arg) => arg.startsWith("--ou"))) return undefined;
      root = dir === undefined ? undefined : worktreeRoot(dir);
      if (root === undefined) return undefined;
    } else if (!STAYS.has(name)) return undefined;
    if (dir === undefined) return undefined;
    result.push({ words: parts, dirs: root === undefined ? [dir] : [dir, root] });
  }
  return result;
}

// findPath と同じ。ただし、cd <フォルダ> && と git -C <フォルダ> で居場所が確実に決まる形は、そこと、git の作業ツリーの根だけを起点にする。cwd が守る場所の中なら、絞らない。
export function findPathFromLocation(command: string, cwd: string, wanted: (path: string) => boolean): { path: string; certain: boolean } | undefined {
  const segments = wanted(cwd) ? undefined : located(command, cwd);
  if (segments === undefined) {
    const path = findPath(command, cwd, wanted);
    return path === undefined ? undefined : { path, certain: false };
  }
  for (const { words, dirs } of segments) {
    const hit = hitIn(words, dirs, wanted);
    if (hit !== undefined) return { path: hit, certain: true };
  }
  return undefined;
}

// 当たるのが、相対パスを cwd から解いたときの、known の場所だけか。文が別のフォルダへ移っていれば、取り違えの見込みが高い。
export function onlyFromCwd(command: string, cwd: string, wanted: (path: string) => boolean, known: (path: string) => boolean): boolean {
  if (wanted(cwd)) return false;
  const words = partsOf(looseCommands(command).flat());
  return hitIn(words, movedDirs(command.replace(/[;&|()]/g, " $& "), cwd), wanted) === undefined && hitIn(words, [cwd], (path) => wanted(path) && !known(path)) === undefined;
}
