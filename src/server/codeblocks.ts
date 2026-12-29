import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { isShellLanguage } from "../shared/shellblocks.ts";

export type ShellBlock = { offset: number; code: string };

type Node = { type: string; lang?: string | null; value?: string; children?: Node[]; position?: { start: { offset?: number } } };

const parser = unified().use(remarkParse).use(remarkGfm);

// 画面と同じ読み方（react-markdown と同じ remark）で、シェルのコードブロックを拾う。offset は本文の中の始まりの位置。
export function shellBlocks(markdown: string): ShellBlock[] {
  const found: ShellBlock[] = [];
  const visit = (node: Node) => {
    const offset = node.position?.start.offset;
    if (node.type === "code" && isShellLanguage(node.lang) && offset !== undefined) found.push({ offset, code: node.value ?? "" });
    node.children?.forEach(visit);
  };
  visit(parser.parse(markdown) as Node);
  return found;
}
