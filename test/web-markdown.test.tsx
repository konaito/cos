import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "../src/web/chat/Markdown.tsx";

const render = (text: string) => renderToStaticMarkup(<Markdown text={text} />);
const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);

describe("本文に裸で書かれた URL", () => {
  test("直後の全角の閉じかっこをリンクに含めない", () => {
    const html = render("- Bun: **1.5.0**（https://github.com/oven-sh/bun/releases）");
    expect(hrefs(html)).toEqual(["https://github.com/oven-sh/bun/releases"]);
    expect(html).toContain("releases</a>）");
  });

  test("句読点の後ろの文をリンクに含めない", () => {
    const html = render("出典は https://example.com/a、https://example.com/b。以上");
    expect(hrefs(html)).toEqual(["https://example.com/a", "https://example.com/b"]);
    expect(html).toContain("</a>。以上");
  });

  test("日本語のパスは切らない", () => {
    const html = render("https://ja.wikipedia.org/wiki/日本 を読む");
    expect(hrefs(html).map((href) => decodeURI(href ?? ""))).toEqual(["https://ja.wikipedia.org/wiki/日本"]);
  });

  test("文字を付けたリンクの宛先は変えない", () => {
    const html = render("[一覧（公式）](https://example.com/a)");
    expect(hrefs(html)).toEqual(["https://example.com/a"]);
    expect(html).toContain("一覧（公式）</a>");
  });
});
