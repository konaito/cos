type Node = { type: string; url?: string; value?: string; children?: Node[] };

const FULL_WIDTH_PUNCTUATION = "（）「」『』【】〈〉《》［］｛｝、。，．：；！？…";
const BARE_URL = new RegExp(`https?://[^\\s${FULL_WIDTH_PUNCTUATION}]+`, "g");

const text = (value: string): Node => ({ type: "text", value });
const link = (url: string): Node => ({ type: "link", url, children: [text(url)] });

function splitBareUrl(source: string): Node[] {
  const nodes: Node[] = [];
  let end = 0;
  for (const match of source.matchAll(BARE_URL)) {
    if (match.index > end) nodes.push(text(source.slice(end, match.index)));
    nodes.push(link(match[0]));
    end = match.index + match[0].length;
  }
  if (end < source.length) nodes.push(text(source.slice(end)));
  return nodes;
}

function visit(node: Node): void {
  if (!node.children) return;
  node.children = node.children.flatMap((child) => {
    const label = child.type === "link" && child.children?.length === 1 ? child.children[0]?.value : undefined;
    if (label !== undefined && label === child.url) return splitBareUrl(label);
    visit(child);
    return [child];
  });
}

export function remarkBareUrls() {
  return (tree: unknown) => visit(tree as Node);
}
