import { homedir } from "node:os";

export const TEXT_COMMANDS = new Set(["echo", "printf", "cat", "grep", "rg", "ls", "cd", "find", "sed", "awk", "head", "tail", "jq", "mkdir", "cp", "mv", "rm", "touch"]);

export const programOf = (path: string) => path.split("/").at(-1)!;

const REDIRECTS = [/^2>&1(?=$|[\s;|&])/, /^[12]?>\s?\/dev\/null(?=$|[\s;|&])/];
const OPERATORS = ["&&", "||", ";", "|", "\n"];

type Parsed = { segments: string[][]; operators: string[] } | { unreadable: string };

// シェルの文のうち、引用符と && || ; | と /dev/null への出力だけを読む。読めない形は通さない側に倒す。
export function parseSimpleCommands(command: string): Parsed {
  const segments: string[][] = [];
  const operators: string[] = [];
  let words: string[] = [];
  let word: string | undefined;
  const endWord = () => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };

  for (let i = 0; i < command.length; ) {
    const char = command[i]!;
    const rest = command.slice(i);
    if (char === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return { unreadable: "閉じていない引用符" };
      word = (word ?? "") + command.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (char === '"') {
      word ??= "";
      i++;
      while (i < command.length && command[i] !== '"') {
        if (command[i] === "`" || command[i] === "$") {
          const home = /^\$(HOME\b|\{HOME\})/.exec(command.slice(i));
          if (!home) return { unreadable: "コマンド置換か変数の展開" };
          word += homedir();
          i += home[0].length;
          continue;
        }
        if (command[i] === "\\" && /["\\$`]/.test(command[i + 1] ?? "")) i++;
        word += command[i] ?? "";
        i++;
      }
      if (i >= command.length) return { unreadable: "閉じていない引用符" };
      i++;
      continue;
    }
    if (word === undefined) {
      const redirect = REDIRECTS.map((pattern) => pattern.exec(rest)).find((match) => match !== null);
      if (redirect) {
        i += redirect[0].length;
        continue;
      }
    }
    const operator = OPERATORS.find((candidate) => rest.startsWith(candidate));
    if (operator) {
      endSegment();
      operators.push(operator);
      i += operator.length;
      continue;
    }
    if (char === " " || char === "\t") {
      endWord();
      i++;
      continue;
    }
    if (char === "$") {
      const home = /^\$(HOME\b|\{HOME\})/.exec(rest);
      if (!home) return { unreadable: "コマンド置換か変数の展開" };
      word = (word ?? "") + homedir();
      i += home[0].length;
      continue;
    }
    if (char === "~" && word === undefined && /^~(?=$|[\s/;|&])/.test(rest)) {
      word = homedir();
      i++;
      continue;
    }
    if (char === "#" && word === undefined) return { unreadable: "コメント" };
    if ("`<>&(){}\\\r".includes(char)) return { unreadable: `「${char === "\r" ? "CR" : char}」を使う形` };
    word = (word ?? "") + char;
    i++;
  }
  endSegment();
  return { segments, operators };
}

const WRAPPERS = new Set(["env", "command", "nohup", "exec", "time", "caffeinate", "timeout", "sudo", "xargs"]);
const SHELLS = new Set(["bash", "sh", "zsh"]);

// 引用符の中の文字は区切りとして読まない。コミットの文や PR の本文に書いた語を、コマンドと取り違えないため。
export function looseCommands(command: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word: string | undefined;
  const endWord = () => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if (char === "'" || char === '"') {
      word ??= "";
      for (i++; i < command.length && command[i] !== char; i++) {
        if (char === '"' && command[i] === "\\") i++;
        else if (char === '"' && (command[i] === "`" || command.startsWith("$(", i))) {
          const inner = substitution(command, i);
          commands.push(...looseCommands(inner.text));
          word += command.slice(i, inner.end);
          i = inner.end - 1;
          continue;
        }
        word += command[i] ?? "";
      }
    } else if (char === "\\") {
      i++;
      if (command[i] !== "\n") word = (word ?? "") + (command[i] ?? "");
    } else if (/[;|&\n(){}`]/.test(char)) endCommand();
    else if (/\s/.test(char)) endWord();
    else word = (word ?? "") + char;
  }
  endCommand();
  return commands.flatMap(unwrap);
}

// 二重引用符の中でも、コマンド置換はシェルが実行する。
function substitution(command: string, start: number): { text: string; end: number } {
  if (command[start] === "`") {
    const close = command.indexOf("`", start + 1);
    const end = close < 0 ? command.length : close;
    return { text: command.slice(start + 1, end), end: end + 1 };
  }
  let depth = 0;
  for (let i = start + 1; i < command.length; i++) {
    if (command[i] === "(") depth++;
    if (command[i] === ")" && --depth === 0) return { text: command.slice(start + 2, i), end: i + 1 };
  }
  return { text: command.slice(start + 2), end: command.length };
}

function unwrap(words: string[]): string[][] {
  let rest = words;
  for (;;) {
    const [first = "", ...tail] = rest;
    if (/^[A-Za-z_]\w*=/.test(first) || first === "$") rest = tail;
    else if (WRAPPERS.has(first)) {
      const next = tail.findIndex((word) => !/^(-|\d+[smh]?$)/.test(word) && !/^[A-Za-z_]\w*=/.test(word));
      if (next < 0) return [];
      rest = tail.slice(next);
    } else break;
  }
  if (rest.length === 0) return [];
  const script = SHELLS.has(rest[0]!) ? rest.findIndex((word) => /^-[a-z]*c$/.test(word)) : -1;
  if (script > 0) return looseCommands(rest[script + 1] ?? "");
  if (rest[0] === "eval") return looseCommands(rest.slice(1).join(" "));
  return [rest];
}

// 引用した区切り（<<'EOF'）の here-document の本文は、展開されないただの文。コミットの文や PR の本文をコマンドと読まないように外す。
// 本文を解釈して動かすプログラムに渡すものは残す。
export function withoutTextHeredocs(command: string): string {
  const kept: string[] = [];
  let until: string | undefined;
  for (const line of command.split("\n")) {
    if (until !== undefined) {
      if (line.trim() === until) until = undefined;
      continue;
    }
    kept.push(line);
    const open = /<<-?\s*(['"])(\w+)\1/.exec(line);
    if (open && !/(^|[\s;|&(/])(ba|z|da)?sh\b|\b(python3?|node|bun|deno|ruby|perl|osascript|psql|sqlite3)\b/.test(line)) until = open[2];
  }
  return kept.join("\n");
}
