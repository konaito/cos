import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AttentionButton } from "../src/web/app/Attention.tsx";
import { ATTENTION_KINDS } from "../src/shared/attention.ts";

test("この24時間の分があっても、見出しの印に点は重ねず、件数は読み上げに残す", () => {
  const items = ATTENTION_KINDS.map((kind) => ({ key: kind, fingerprint: "f", kind, conversationId: "c-1", conversationTitle: "会話", text: "", since: new Date().toISOString() }));
  const html = renderToStaticMarkup(<AttentionButton attention={{ data: { items, running: { bots: 0, replies: 0, waiting: 0 } }, refresh: () => {} }} limit={undefined} />);

  expect(html).not.toContain('data-part="attention-new"');
  expect(html).toContain("この24時間に4件");
});
