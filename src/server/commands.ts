import { homedir } from "node:os";

export const TEXT_COMMANDS = new Set(["echo", "printf", "cat", "grep", "rg", "ls", "cd", "find", "sed", "awk", "head", "tail", "jq", "mkdir", "cp", "mv", "rm", "touch"]);

export const programOf = (path: string) => path.split("/").at(-1)!;

const REDIRECTS = [/^2>&1(?=$|[\s;|&])/, /^[12]?>\s?\/dev\/null(?=$|[\s;|&])/];
// 読むだけの判定だけが読む形。どれもファイルを作らない。
const READ_REDIRECTS = [...REDIRECTS, /^1?>&2(?=$|[\s;|&])/, /^(&|[12])?>>?\s?\/dev\/null(?=$|[\s;|&])/, /^0?<\s?\/dev\/null(?=$|[\s;|&])/];
// 出力をまとめる指定と捨てる指定は、コマンドの引数にならない。空白の後ろの分だけを外すので、ref の名前は変わらない。
export const withoutMergedOutput = (command: string) => command.replace(/(?<=\s)(?:\d?>&\d|[&\d]?>>?\s?\/dev\/null)(?=$|[\s;|&)'"])/g, "");
const OPERATORS = ["&&", "||", ";", "|", "\n"];

export type Part = { text: string; quoted: boolean } | { variable: string; quoted: boolean };
export type Word = Part[];
// before は、前の文との間にある区切り。
export type Clause = { words: Word[]; before: string[] };

type Parsed = { segments: string[][]; operators: string[] } | { unreadable: string };
type Scanned = { clauses: Clause[]; operators: string[] } | { unreadable: string };

// シェルの文のうち、引用符と && || ; | と /dev/null への出力だけを読む。読めない形は通さない側に倒す。
export function parseSimpleCommands(command: string): Parsed {
  const scanned = scan(command, false);
  if ("unreadable" in scanned) return scanned;
  const segments = scanned.clauses.map(({ words }) => words.map((word) => word.map((part) => ("text" in part ? part.text : "")).join("")));
  return { segments, operators: scanned.operators };
}

// 上に加えて、$name と ${name} を値を決めないまま残す。値が決まるかどうかは呼んだ側が確かめる。
export const parseWithVariables = (command: string): Scanned => scan(command, true);

function scan(command: string, variables: boolean): Scanned {
  const clauses: Clause[] = [];
  const operators: string[] = [];
  const redirects = variables ? READ_REDIRECTS : REDIRECTS;
  let words: Word[] = [];
  let word: Word | undefined;
  let before: string[] = [];
  const add = (text: string, quoted: boolean) => {
    word ??= [];
    const last = word.at(-1);
    if (last && "text" in last && last.quoted === quoted) last.text += text;
    else word.push({ text, quoted });
  };
  const endWord = () => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endClause = () => {
    endWord();
    if (words.length === 0) return;
    clauses.push({ words, before });
    words = [];
    before = [];
  };
  // i の位置の $ を読んで、使った長さを返す。
  const dollar = (i: number, quoted: boolean): number | { unreadable: string } => {
    const rest = command.slice(i);
    const home = /^\$(HOME\b|\{HOME\})/.exec(rest);
    const found = home ?? (variables ? /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/.exec(rest) : null);
    if (!found) return { unreadable: "コマンド置換か変数の展開" };
    const length = found[0].length;
    // {} の無い形では、zsh は "$a[x]" の添字の中を計算し、$a:s,x,y, は値を書き換え、$aé は aé という名前を読む。
    if (!found[0].endsWith("}") && /^(\[|:[A-Za-z&]|[^\x00-\x7f])/.test(command.slice(i + length))) return { unreadable: "変数の後ろに [ や :h や ASCII 以外の文字を続ける形（${名前} と書く）" };
    if (home) add(homedir(), quoted);
    else (word ??= []).push({ variable: (found[1] ?? found[2])!, quoted });
    return length;
  };

  for (let i = 0; i < command.length; ) {
    const char = command[i]!;
    const rest = command.slice(i);
    if (char === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return { unreadable: "閉じていない引用符" };
      add(command.slice(i + 1, end), true);
      i = end + 1;
      continue;
    }
    if (char === '"') {
      add("", true);
      i++;
      while (i < command.length && command[i] !== '"') {
        if (command[i] === "`") return { unreadable: "コマンド置換か変数の展開" };
        if (command[i] === "$") {
          const used = dollar(i, true);
          if (typeof used !== "number") return used;
          i += used;
          continue;
        }
        if (command[i] === "\\" && /["\\$`]/.test(command[i + 1] ?? "")) i++;
        add(command[i] ?? "", true);
        i++;
      }
      if (i >= command.length) return { unreadable: "閉じていない引用符" };
      i++;
      continue;
    }
    if (word === undefined) {
      const redirect = redirects.map((pattern) => pattern.exec(rest)).find((match) => match !== null);
      if (redirect) {
        i += redirect[0].length;
        continue;
      }
    }
    const operator = OPERATORS.find((candidate) => rest.startsWith(candidate));
    if (operator) {
      endClause();
      operators.push(operator);
      before.push(operator);
      i += operator.length;
      continue;
    }
    if (char === " " || char === "\t") {
      endWord();
      i++;
      continue;
    }
    if (char === "$") {
      const used = dollar(i, false);
      if (typeof used !== "number") return used;
      i += used;
      continue;
    }
    if (char === "~" && word === undefined && /^~(?=$|[\s/;|&])/.test(rest)) {
      add(homedir(), false);
      i++;
      continue;
    }
    if (char === "#" && word === undefined) return { unreadable: "コメント" };
    if ("`<>&(){}\\\r".includes(char)) return { unreadable: `「${char === "\r" ? "CR" : char}」を使う形` };
    add(char, false);
    i++;
  }
  endClause();
  return { clauses, operators };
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

// 引用符の外で、シェルが語を作り変えない文字と区切り。
const AS_WRITTEN = /^[A-Za-z0-9 \t\n_.,:/=@%+\-;|&<>]$/;
// 二重引用符の中で、語の数が増えず、コマンドも動かない $ の形。
const QUOTED_DOLLAR = /^\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*(?![\w[])|\?|(?![\w{([@*=^~#+!$-]))/;

// globs は、引用符の外の * ? [ と波括弧の展開。rewritable は、ほかの理由も含めて、書いたとおりの引数にならないかもしれないこと。
export function shellShape(command: string): { globs: boolean; rewritable: boolean; words: string[] } {
  const words: string[] = [];
  let globs = false;
  let rewritable = false;
  let word: string | undefined;
  let program: string | undefined;
  let heredocs: { end: string; tabs: boolean }[] = [];
  const add = (text: string) => (word = (word ?? "") + text);
  // 引用した < と > で始まる語は、判定がリダイレクトと取り違える。
  const addQuoted = (text: string) => {
    const before = word ?? "";
    if (/^(\d*|&)$/.test(before) && /^(\d*|&)[<>]/.test(before + text)) rewritable = true;
    add(text);
  };
  const endWord = () => {
    if (word === undefined) return;
    program ??= programOf(word);
    words.push(word);
    word = undefined;
  };
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    const rest = command.slice(i);
    if (char === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) rewritable = true;
      addQuoted(command.slice(i + 1, end < 0 ? command.length : end));
      i = end < 0 ? command.length : end;
    } else if (char === '"') {
      add("");
      for (i++; i < command.length && command[i] !== '"'; i++) {
        if (command[i] === "\\") addQuoted(command[++i] ?? "");
        else {
          if (command[i] === "`" || (command[i] === "$" && !QUOTED_DOLLAR.test(command.slice(i)))) rewritable = true;
          addQuoted(command[i]!);
        }
      }
      if (i >= command.length) rewritable = true;
    } else if (char === "\\") {
      if (command[++i] !== "\n") {
        rewritable = true;
        add(command[i] ?? "");
      }
    } else if (char === "#" && word === undefined) {
      rewritable = true;
      const end = command.indexOf("\n", i);
      i = (end < 0 ? command.length : end) - 1;
    } else if (rest.startsWith("$?")) {
      rewritable = true;
      add("$?");
      i++;
    } else {
      if (!AS_WRITTEN.test(char) || (char === "=" && word === undefined) || /^<\d*-\d*>/.test(rest)) rewritable = true;
      if (char === "*" || char === "?" || /^\[(?![[\s]|$)/.test(rest) && command[i - 1] !== "[" || /^\{[^{}\n]*(,|\.\.)[^{}\n]*\}/.test(rest)) globs = true;
      // 本文を読み飛ばすのは、ただの文にする cat と tee だけ。ほかは本文も文として調べる。
      const heredoc = /^<<(-?)[ \t]*(['"])(\w+)\2/.exec(rest);
      if (heredoc && command[i - 1] !== "<") {
        endWord();
        if (program === "cat" || program === "tee") heredocs.push({ end: heredoc[3]!, tabs: heredoc[1] === "-" });
        i += heredoc[0].length - 1;
      } else if (/[ \t\n;|&<>]/.test(char)) {
        endWord();
        if (/[\n;|&]/.test(char)) program = undefined;
        if (char === "\n") {
          for (const { end, tabs } of heredocs) {
            while (i < command.length) {
              const next = command.indexOf("\n", i + 1);
              const line = command.slice(i + 1, next < 0 ? command.length : next);
              i = next < 0 ? command.length : next;
              if ((tabs ? line.replace(/^\t+/, "") : line) === end) break;
            }
          }
          heredocs = [];
        }
      } else add(char);
    }
  }
  endWord();
  return { globs, rewritable, words };
}
