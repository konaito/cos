// 会話のコードブロックのうち、どれを再生ボタンで動かせるか。画面とサーバーが同じ判定を使う。

export const SHELL_LANGUAGES = ["sh", "bash", "zsh", "shell"] as const;
export const isShellLanguage = (language: string | undefined | null): boolean => (SHELL_LANGUAGES as readonly string[]).includes(language ?? "");

// 画面で見えないか、別の文字に見える物。改行、タブ、半角の空白は除く。絵文字の直後の FE0F は見え方を選ぶだけなので除く。
const HIDDEN = /(?!\n|\t| )(?:[\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}]|(?<!\p{Extended_Pictographic})\uFE0F|(?!\uFE0F)\p{Default_Ignorable_Code_Point}|\u2800)/gu;

const codeOf = (character: string) => `U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;

// 見えない文字を [U+202E] の形にして返す。無ければ、そのまま返る。
export function revealHidden(code: string): { text: string; found: string[] } {
  const found = new Set<string>();
  const text = code.replace(HIDDEN, (character) => {
    found.add(codeOf(character));
    return `[${codeOf(character)}]`;
  });
  return { text, found: [...found] };
}

// <アドレス>、{{name}}、YOUR_TOKEN のような、書き換えてから使う場所。`< 入力 > 出力` のリダイレクトは、< の後か > の前に空白がある。
const PLACEHOLDER = /(?<!<)<(?![<(=\s&])[^<>\n]{1,60}(?<![\s])>|\{\{[^{}\n]{1,60}\}\}|\bYOUR_[A-Z0-9_]+\b/;

const ALWAYS_INTERACTIVE = new Set(["vi", "vim", "nvim", "nano", "emacs", "less", "more", "man", "top", "htop", "passwd", "ssh-add", "su", "login", "tmux", "screen"]);
const INTERACTIVE = [
  /^sudo\b(?!\s+(-\S*n|--non-interactive)\b)/,
  /^gh\s+auth\s+(login|refresh)\b/,
  /^(docker|podman)\s+(run|exec)\b.*\s(-[a-z]*it[a-z]*|-[a-z]*ti[a-z]*|--interactive)\b/,
  /^ssh\s+(-\S+\s+)*[^-\s]\S*\s*$/,
  /^(python3?|node|bun\s+repl|irb|psql|sqlite3|mysql|zsh|bash|sh)\s*$/,
  /^git\s+(rebase|add)\b.*\s(-i|-p|--interactive|--patch)\b/,
  /^claude\s*$/,
];

function interactive(code: string): boolean {
  return code
    .replace(/\\\n/g, " ")
    .split(/\n|&&|\|\||;/)
    .map((part) => part.trim().replace(/^([A-Za-z_]\w*=\S*\s+)+/, ""))
    .some((part) => ALWAYS_INTERACTIVE.has(part.split(/\s+/)[0] ?? "") || INTERACTIVE.some((pattern) => pattern.test(part)));
}

export type Blocked = { reason: "placeholder" | "interactive" | "hidden" | "empty"; message: string };

export function blockedReason(code: string): Blocked | undefined {
  const { found } = revealHidden(code);
  if (found.length > 0) return { reason: "hidden", message: `見えない文字が含まれるため実行できません（${found.join("、")}）` };
  if (code.trim() === "") return { reason: "empty", message: "コマンドが空です" };
  if (PLACEHOLDER.test(code)) return { reason: "placeholder", message: "書き換える場所が残っています" };
  if (interactive(code)) return { reason: "interactive", message: "対話が必要なため実行できません" };
  return undefined;
}
