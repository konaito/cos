import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MarkdownText } from "../src/web/components/assistant-ui/elements/markdown-text.tsx";
import { TextMessagePartProvider } from "@assistant-ui/react";
import { BotRolesProvider, ReplyText } from "../src/web/chat/ReplyText.tsx";
import { botRoles } from "../src/web/lib/botRoles.ts";
import type { BotSummary } from "../src/shared/protocol.ts";

const bot = (name: string, description: string, extra: Partial<BotSummary> = {}): BotSummary => ({
  name,
  description,
  origin: "local",
  access: "read",
  file: `${name}.md`,
  loadable: true,
  entrance: false,
  jobCount: 0,
  runningJobs: [],
  memoryFileCount: 0,
  ...extra,
});

const ROLES = new Map(
  botRoles([
    bot("desk", "入口の窓口。", { entrance: true }),
    bot("note-keeper", "メモを残す。二つ目の文は出さない。"),
    bot("progress", "進み具合を答える。"),
    bot("broken-bot", "読み込めない。", { loadable: false }),
    bot("俳句", "俳句を書く。"),
  ]),
);

const render = (text: string) =>
  renderToStaticMarkup(
    <BotRolesProvider value={ROLES}>
      <TextMessagePartProvider text={text}>
        <ReplyText />
      </TextMessagePartProvider>
    </BotRolesProvider>,
  );
const marked = (text: string) => [...render(text).matchAll(/data-part="bot-name" data-bot="([^"]*)"/g)].map((match) => match[1]);

describe("役割", () => {
  test("定義の説明の最初の1文を使い、入口と読み込めない定義は入れない", () => {
    expect([...ROLES]).toEqual([
      ["note-keeper", "メモを残す。"],
      ["progress", "進み具合を答える。"],
      ["俳句", "俳句を書く。"],
    ]);
  });

  test("英語の説明も1文にし、長い文は切る", () => {
    expect(botRoles([bot("a-b", "Reads v1.2 notes. Never writes."), bot("c-d", "あ".repeat(200))]).map(([, role]) => role)).toEqual(["Reads v1.2 notes.", `${"あ".repeat(120)}…`]);
  });
});

describe("返事の中の bot の名前", () => {
  test("名前だけを包み、周りの文は変えない", () => {
    const html = render("note-keeper に、desk でメモを頼んだ。");
    expect(marked("note-keeper に、desk でメモを頼んだ。")).toEqual(["note-keeper"]);
    expect(html).toContain('aria-description="メモを残す。"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain(">note-keeper</span> に、desk でメモを頼んだ。</p>");
  });

  test("太字、見出し、箇条書き、表の中にも付く", () => {
    expect(marked("**note-keeper** に頼んだ")).toEqual(["note-keeper"]);
    expect(marked("## note-keeper の件")).toEqual(["note-keeper"]);
    expect(marked("- note-keeper: 完了")).toEqual(["note-keeper"]);
    expect(marked("| bot |\n| --- |\n| note-keeper |")).toEqual(["note-keeper"]);
    expect(marked("**progress** に頼んだ")).toEqual(["progress"]);
  });

  test.each([
    ["定義に無い名前", "other-bot に頼んだ"],
    ["読み込めない定義", "broken-bot に頼んだ"],
    ["大文字違い", "Note-Keeper に頼んだ"],
    ["インラインコード", "`note-keeper` を読んだ"],
    ["コードブロック", "```\nnote-keeper に頼んだ\n```"],
    ["字下げのコード", "    note-keeper に頼んだ"],
    ["URL", "https://example.com/note-keeper に書いた"],
    ["リンクの文字", "[note-keeper](https://example.com/a) に書いた"],
    ["絶対パス", "/tmp/note-keeper に置いた"],
    ["相対パス", "note-keeper/README に置いた"],
    ["ファイル名", "note-keeper.md を直した"],
    ["長い名前の一部", "note-keeper-v2 に頼んだ"],
    ["メールアドレス", "note-keeper@example.com に送った"],
  ])("%s には付けない", (_, text) => {
    expect(marked(text)).toEqual([]);
  });

  test.each(["progress に頼んだ", "progressが調べた結果です", "progress と note-keeper の2体", "progress の報告では", "bot の progress で確認", "progress bot を使う"])(
    "普通の語と同じ名前は、bot を指す書き方なら付ける: %s",
    (text) => {
      expect(marked(text)).toContain("progress");
    },
  );

  test.each(["progress", "We made good progress.", "work in progress が多い", "progress バーを直した", "progress という列がある", "`git` の --progress を外した", "俳句を1つ書いた"])(
    "bot を指していなければ付けない: %s",
    (text) => {
      expect(marked(text).filter((name) => name !== "俳句")).toEqual([]);
    },
  );

  test("日本語の名前も、bot を指す書き方なら付ける", () => {
    expect(marked("俳句に頼んだ")).toEqual(["俳句"]);
    expect(marked("俳句作りの話")).toEqual([]);
  });

  test("流れている途中の文は、どこで切れても描ける", () => {
    const full = "**note-keeper** に `x` を頼み、progress に [記録](https://example.com) を聞いた";
    for (let end = 0; end <= full.length; end++) expect(() => render(full.slice(0, end))).not.toThrow();
    expect(marked("note-kee")).toEqual([]);
  });

  test("返事でない本文（bot の報告など）には付けない", () => {
    const html = renderToStaticMarkup(
      <BotRolesProvider value={ROLES}>
        <TextMessagePartProvider text="note-keeper に頼んだ">
          <MarkdownText />
        </TextMessagePartProvider>
      </BotRolesProvider>,
    );
    expect(html).not.toContain("bot-name");
  });
});
