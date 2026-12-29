import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SidebarProvider } from "../src/web/components/ui/sidebar.tsx";
import { UpdateNotice, WaitingNotice } from "../src/web/app/UpdateNotice.tsx";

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

test("新しい版を待つ文は、サイドバーが開いていれば CoS の横、閉じていれば上の header の片方にだけ出す", () => {
  const waiting = { holding: false, phase: "waiting" } as const;
  const places = (open: boolean, update: Parameters<typeof WaitingNotice>[0]["update"]) =>
    renderToStaticMarkup(
      <SidebarProvider defaultOpen={open}>
        <WaitingNotice update={update} place="sidebar" />
        <WaitingNotice update={update} place="header" />
      </SidebarProvider>,
    ).match(/data-place="\w+"/g) ?? [];
  expect(places(true, waiting)).toEqual(['data-place="sidebar"']);
  expect(places(false, waiting)).toEqual(['data-place="header"']);
  for (const update of [undefined, { holding: false }, { holding: false, phase: "current" }, { holding: true, phase: "waiting" }] as const) {
    expect(places(true, update)).toEqual([]);
    expect(places(false, update)).toEqual([]);
  }
  expect(render(waiting)).toBe("");
});
