import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { UpdateNotice } from "../src/web/app/UpdateNotice.tsx";

const render = (update: Parameters<typeof UpdateNotice>[0]["update"]) => renderToStaticMarkup(<UpdateNotice update={update} />);

test("更新の表示は、古いサーバーと、何も無いときは出さない", () => {
  expect(render(undefined)).toBe("");
  expect(render({ holding: false })).toBe("");
  expect(render({ holding: false, phase: "current" })).toBe("");
});

test("後回し、持ち主の操作、反映した版を出す", () => {
  expect(render({ holding: true, phase: "draining" })).toContain("後に回しています");
  expect(render({ holding: false, phase: "needs_owner", reason: "理由", command: "bun run updater approve abc" })).toContain("bun run updater approve abc");
  expect(render({ holding: false, phase: "current", applied: { version: "abcdef0123", at: new Date().toISOString() } })).toContain("abcdef0 に更新しました");
});
