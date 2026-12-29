// main に入った版のうち、持ち主が確かめるまで反映しない差分の決まり。
// main へのマージを、反映の許可とみなす。bot が自分でマージできない範囲は、持ち主がマージしている。
// 待つのは、bot が自分でマージできるファイルのうち、反映すると bot の柵の外でコマンドが動く物だけ。
// 判定するのは、反映する前に入っている版のこのファイル。

// bot が自分でマージできる（src/server/authority.ts）のに、Claude Code が指示として読み込むファイル。
const SKILL = /^\.claude\/skills\/verify-cos\/(.*\/)?skill\.md$/i;
// 本文の !`…` と ```! は、スキルを読み込むときに、道具の hook とは別にコマンドを動かす。
const RUNS_COMMANDS = /!`|^\s*(`{3,}|~{3,})\s*!/m;
// ほかの項目（hooks、allowed-tools など）は、コマンドを動かすか、許可を広げる。
const PLAIN_FIELDS = new Set(["name", "description"]);

export type Change = { status: string; path: string; oldMode: string; newMode: string };
// 反映する版の中身。読めなければ undefined。
export type Read = (path: string) => string | undefined;

export const needsContent = (path: string) => SKILL.test(path);

function plainFrontmatter(text: string): boolean {
  if (!/^\uFEFF?\s*---/.test(text)) return true;
  const block = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(text)?.[1];
  // 1行に1項目の形だけを読む。続きの行、引用した鍵、読めない形は待つ。
  return block !== undefined && block.split(/\r?\n/).every((line) => PLAIN_FIELDS.has(/^([\w-]+): \S/.exec(line)?.[1] ?? ""));
}

function runsOutsideGuards({ status, path, newMode }: Change, read: Read): boolean {
  if (!needsContent(path) || status === "D") return false;
  // 実行権とリンクは、中身を見ても何が動くか分からない。
  if (newMode !== "100644") return true;
  const text = read(path);
  return text === undefined || RUNS_COMMANDS.test(text) || !plainFrontmatter(text);
}

export const waitingPaths = (changes: Change[], read: Read): string[] => changes.filter((change) => runsOutsideGuards(change, read)).map((change) => change.path);
