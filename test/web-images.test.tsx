import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "../src/web/chat/Markdown.tsx";
import { fileUrl, localImageHref, localImagePaths } from "../src/web/lib/localImages.ts";

const PATH = "/example/.cos/space/work/implementer/b-1/favicon-compare.png";
const render = (text: string) => renderToStaticMarkup(<Markdown text={text} />);
const sources = (html: string) => [...html.matchAll(/<img src="([^"]*)"/g)].map((match) => match[1]);

describe("返事の中の手元の画像", () => {
  test.each([
    ["裸", `比較は ${PATH} にある。`],
    ["日本語に続けて", `比較画像：${PATH}（3案）`],
    ["バッククォート", `\`${PATH}\``],
    ["リンク", `[比較](${PATH})`],
    ["画像", `![比較](${PATH})`],
    ["コードの塊", `\`\`\`\n${PATH}\n\`\`\``],
  ])("%s の形でも画像を出す", (_name, text) => {
    expect(sources(render(text))).toContain(fileUrl(PATH));
    expect(localImagePaths(text)).toEqual([PATH]);
  });

  test("同じパスは1枚にする", () => {
    expect(localImagePaths(`${PATH} と [これ](${PATH})`)).toEqual([PATH]);
  });

  test("URL、相対パス、画像でないパスは拾わない", () => {
    expect(localImagePaths("https://example.com/a.png work/a.png ./a.png ~/a.png //host/a.png /a.png.bak /a.pngx /dir.png/file.txt")).toEqual([]);
  });

  test("リンクの宛先は、手元の画像のときだけ替える", () => {
    expect(localImageHref("/x/%E5%9B%B3.svg")).toBe(fileUrl("/x/図.svg"));
    for (const href of ["https://example.com/a.png", "/bots", "/api/images/a.png", "a.png"]) expect(localImageHref(href)).toBe(href);
  });

  test("外の画像は、これまでどおり読みに行かない", () => {
    expect(sources(render("![x](https://example.com/a.png)"))).toEqual([]);
  });
});
