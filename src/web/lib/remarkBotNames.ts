type Node = { type: string; value?: string; children?: Node[]; data?: object };
type Piece = { node: Node; start: number };
type Match = { start: number; end: number; name: string };

// 名前を探す塊。コードブロックは子を持たないので、ここに来ない。
const BLOCKS = new Set(["paragraph", "heading", "tableCell"]);
// 中の文も探す飾り。ほかの要素（インラインコード、リンク、画像など）は探さず、前後の文脈で1文字ぶんに数える。
const WRAPPERS = new Set(["emphasis", "strong", "delete"]);
const OPAQUE = "\uFFFC";

// 識別子、ファイル名、パス、URL、メールアドレスの一部は、名前と数えない。
const JOINED_BEFORE = /[\p{Script=Latin}\p{N}_\-./\\@#=~:$]$/u;
const JOINED_AFTER = /^(?:[\p{Script=Latin}\p{N}_\-/\\@=]|\.[\p{Script=Latin}\p{N}_]|:\S)/u;

// ハイフンか下線でつないだ名前は、普通の語と重ならないので、どこにあっても bot の名前と読む。
const COMPOUND = /^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)+$/;
// ほかの名前（progress など）は普通の語にもあるので、bot を指すと分かる書き方のときだけにする。
const CALLED_BOT = /(?<!\p{Script=Latin})bot(?: ?の)?\s*$/iu;
const IN_LATIN_PHRASE = /[\p{Script=Latin}\p{N}][ \t]+$/u;
const ACTS_AS_BOT = /^ ?(?:に|へ|が|は|も|を|と(?!いう)|から|の(?:報告|返事|回答|調査|結果)|bot(?!\p{Script=Latin})|ボット)/iu;

function refersToBot(text: string, { start, end, name }: Match): boolean {
  const before = text.slice(0, start);
  const after = text.slice(end);
  if (JOINED_BEFORE.test(before) || JOINED_AFTER.test(after)) return false;
  if (COMPOUND.test(name) || CALLED_BOT.test(before)) return true;
  return !IN_LATIN_PHRASE.test(before) && ACTS_AS_BOT.test(after);
}

function botName(name: string): Node {
  return { type: "botName", data: { hName: "span", hProperties: { dataBot: name } }, children: [{ type: "text", value: name }] };
}

function split({ node, start }: Piece, matches: Match[]): Node[] {
  const value = node.value!;
  const inside = matches.filter((match) => match.start >= start && match.end <= start + value.length);
  if (inside.length === 0) return [node];
  const nodes: Node[] = [];
  let done = 0;
  for (const match of inside) {
    if (match.start - start > done) nodes.push({ type: "text", value: value.slice(done, match.start - start) });
    nodes.push(botName(match.name));
    done = match.end - start;
  }
  if (done < value.length) nodes.push({ type: "text", value: value.slice(done) });
  return nodes;
}

function markBlock(block: Node, pattern: RegExp): void {
  let text = "";
  const pieces: Piece[] = [];
  const read = (node: Node) => {
    for (const child of node.children ?? []) {
      if (child.type === "text") {
        pieces.push({ node: child, start: text.length });
        text += child.value;
      } else if (WRAPPERS.has(child.type)) read(child);
      else text += child.type === "break" ? "\n" : OPAQUE;
    }
  };
  read(block);

  const matches = [...text.matchAll(pattern)]
    .map((found) => ({ start: found.index, end: found.index + found[0].length, name: found[0] }))
    .filter((match) => refersToBot(text, match));
  if (matches.length === 0) return;
  const replaced = new Map(pieces.map((piece) => [piece.node, split(piece, matches)]));
  const write = (node: Node) => {
    node.children = node.children?.flatMap((child) => {
      if (WRAPPERS.has(child.type)) write(child);
      return replaced.get(child) ?? [child];
    });
  };
  write(block);
}

// 本文の中の bot の名前を、data-bot を付けた span にする。表示の木だけを変え、本文は変えない。
export function remarkBotNames(names: string[]) {
  // 長い名前を先に試す。
  const alternatives = [...names].sort((a, b) => b.length - a.length).map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(alternatives.join("|"), "g");
  const visit = (node: Node) => {
    if (BLOCKS.has(node.type)) markBlock(node, pattern);
    else node.children?.forEach(visit);
  };
  return () => (tree: unknown) => {
    if (names.length > 0) visit(tree as Node);
  };
}
