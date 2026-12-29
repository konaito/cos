import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { looseCommands } from "./commands.ts";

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

export function candidateDirs(command: string, cwd: string): string[] {
  const dirs = new Set<string>([cwd]);
  for (const match of command.matchAll(/(?:\bcd|\s-C)\s+("([^"]+)"|'([^']+)'|(\S+))/g)) {
    const path = match[2] ?? match[3] ?? match[4]!;
    const expanded = path.replace(/^~(?=$|\/)/, process.env.HOME ?? "~");
    dirs.add(isAbsolute(expanded) ? expanded : resolve(cwd, expanded));
  }
  return [...dirs].filter((dir) => existsSync(dir));
}

// 相対パスと cd でたどった先も見る。変数やスクリプトの中のパスまでは見ない。
export function findPath(command: string, cwd: string, wanted: (path: string) => boolean): string | undefined {
  const home = process.env.HOME ?? "";
  const dirs = new Set(candidateDirs(command, cwd));
  const words = looseCommands(command).flat().flatMap((word) => [word, ...word.split(/[=<>,:]+/)]);
  for (const word of new Set(words)) {
    const path = word.replace(/^(~|\$HOME|\$\{HOME\})(?=$|\/)/, home);
    if (path === "" || path.startsWith("-") || /[\s$`]/.test(path)) continue;
    for (const dir of isAbsolute(path) ? ["/"] : dirs) if (wanted(resolve(dir, path))) return resolve(dir, path);
  }
  return undefined;
}
