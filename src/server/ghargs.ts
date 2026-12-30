import { parseSimpleCommands } from "./commands.ts";

// 1つだけの gh のコマンドなら、動詞の後の引数を返す。読めない形と、ほかのコマンドが付いた形は undefined。
export function singleGh(command: string, group: string, verb: string): string[] | undefined {
  const parsed = parseSimpleCommands(command);
  if ("unreadable" in parsed || parsed.segments.length !== 1) return undefined;
  const [name, first, second, ...args] = parsed.segments[0]!;
  return name === "gh" && first === group && second === verb ? args : undefined;
}

export function operands(args: string[]): string[] {
  const found: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-R" || args[i] === "--repo" || args[i] === "--hostname") i++;
    else if (!args[i]!.startsWith("-")) found.push(args[i]!);
  }
  return found;
}

type Flags = { values: Map<string, string>; switches: Set<string>; rest: string[] };

export function readFlags(args: string[], valued: Record<string, string>, switched: Record<string, string>): Flags | string {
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
      if (value === undefined) return `${name} の値がありません`;
      if (flags.values.has(valued[name]!)) return `${name} が2回指定されています`;
      flags.values.set(valued[name]!, value);
    } else if (at < 0 && Object.hasOwn(switched, name)) flags.switches.add(switched[name]!);
    else return `${arg} は付けないでください`;
  }
  return flags;
}
