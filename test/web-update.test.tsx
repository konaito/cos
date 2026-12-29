import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SidebarProvider } from "../src/web/components/ui/sidebar.tsx";
import { UpdateStatus } from "../src/web/app/UpdateStatus.tsx";

type Props = Parameters<typeof UpdateStatus>[0];
// サイドバーが開いていれば CoS の横、閉じていれば上の header。両方を置いて、出た物を見る。
const render = (update: Props["update"], connection?: Props["connection"], open = true) =>
  renderToStaticMarkup(
    <SidebarProvider defaultOpen={open}>
      <UpdateStatus update={update} connection={connection} place="sidebar" />
      <UpdateStatus update={update} connection={connection} place="header" />
    </SidebarProvider>,
  );
const all = (html: string, name: string) => [...html.matchAll(new RegExp(`data-${name}="(\\w+)"`, "g"))].map((match) => match[1]);
const applied = { version: "abcdef0123", at: new Date().toISOString() };

test("更新の表示は、古いサーバーと、何も無いときは出さない", () => {
  for (const update of [undefined, { holding: false }, { holding: false, phase: "current" }] as const) {
    expect(all(render(update), "status")).toEqual([]);
  }
  const old = { ...applied, at: new Date(Date.now() - 25 * 3_600_000).toISOString() };
  expect(all(render({ holding: false, phase: "current", applied: old }), "status")).toEqual([]);
});

test("どの状態も、短い名前を1か所にだけ出す", () => {
  const cases = [
    [{ holding: false, phase: "waiting" }, undefined, "waiting", "更新待ち"],
    [{ holding: true, phase: "waiting" }, undefined, "holding", "依頼を後回し中"],
    [{ holding: false, phase: "current", applied }, undefined, "applied", "更新しました"],
    [{ holding: false, phase: "needs_owner" }, undefined, "needs_owner", "更新の許可待ち"],
    [{ holding: false, phase: "failed" }, undefined, "failed", "反映できず"],
    [{ holding: false, phase: "rolled_back" }, undefined, "rolled_back", "更新を戻した"],
    [{ holding: false, phase: "skipped" }, undefined, "skipped", "更新を見送り"],
    [undefined, "unreachable", "unreachable", "接続できません"],
    [undefined, "session_expired", "session_expired", "ログイン切れ"],
  ] as const;
  for (const [update, connection, status, label] of cases) {
    for (const [open, place] of [[true, "sidebar"], [false, "header"]] as const) {
      const html = render(update, connection, open);
      expect(all(html, "place")).toEqual([place]);
      expect(all(html, "status")).toEqual([status]);
      expect(html).toContain(label);
    }
  }
});

test("接続の切れは読み上げに全文を出し、更新の状態より先に出す", () => {
  const html = render({ holding: false, phase: "needs_owner" }, "unreachable");
  expect(all(html, "status")).toEqual(["unreachable"]);
  expect(html).toContain('role="alert"');
  expect(html).toContain("サーバーにつながりません。");
});
