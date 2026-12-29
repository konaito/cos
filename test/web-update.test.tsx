import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SidebarProvider } from "../src/web/components/ui/sidebar.tsx";
import { UpdateDetail, UpdateStatus } from "../src/web/app/UpdateStatus.tsx";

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
    [{ holding: true, phase: "waiting" }, undefined, "holding", "依頼を保留中"],
    [{ holding: false, phase: "current", applied }, undefined, "applied", "更新しました"],
    [{ holding: false, phase: "needs_owner" }, undefined, "needs_owner", "更新の許可待ち"],
    [{ holding: false, phase: "failed" }, undefined, "failed", "反映できず"],
    [{ holding: false, phase: "rolled_back" }, undefined, "rolled_back", "更新を戻した"],
    [{ holding: false, phase: "skipped" }, undefined, "skipped", "更新を見送り"],
    [undefined, "unreachable", "unreachable", "接続できません"],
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

// 中身は押すまで描かないので、中身の部品を直接描いて、全文を確かめる。
const detail = (update: Props["update"], connection?: Props["connection"]) =>
  renderToStaticMarkup(<UpdateDetail update={update} connection={connection} />).replace(/<[^>]*>/g, "");

test("開いた中身に、状態ごとの全文を出す", () => {
  expect(detail({ holding: false, phase: "waiting" })).toBe("新しいバージョンがあります。実行中の処理が終わり次第、更新します。10分たっても終わらない場合は、いったん止めて更新し、続きから再開します。");
  expect(detail({ holding: true, phase: "waiting" })).toBe(
    "更新のため、新しい依頼の開始を保留しています。送った内容は消えず、更新の後に自動で始まります。",
  );
  expect(detail(undefined, "unreachable")).toBe(
    "サーバーにつながりません。Macのスリープか、サーバーの停止が考えられます。復旧すると自動で再接続し、会話の続きを読み込みます。",
  );
  const at = new Date();
  const when = at.toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  expect(detail({ holding: false, phase: "current", applied: { version: "abcdef0123", at: at.toISOString() } })).toBe(`abcdef0 に更新しました（${when}）。`);
});

test("反映していない状態は、全文、理由、打つコマンドを出す", () => {
  const titles = {
    needs_owner: "新しいバージョンは、確認して許可するまで反映しません。",
    failed: "新しいバージョンが動作確認に通らないので、反映していません。",
    rolled_back: "新しいバージョンが起動できず、元のバージョンに戻しました。",
    skipped: "自動の更新を見送っています。",
  } as const;
  for (const [phase, title] of Object.entries(titles) as [keyof typeof titles, string][]) {
    expect(detail({ holding: false, phase, reason: "理由の文", command: "bun run updater approve abc" })).toBe(
      `${title}理由の文反映するときは、サーバーのMacのターミナルで次を実行します。bun run updater approve abc`,
    );
    expect(detail({ holding: false, phase })).toBe(title);
  }
});

test("状態が重なったら、中身に全部を出す", () => {
  const text = detail({ holding: true, phase: "needs_owner", reason: "理由の文" }, "unreachable");
  for (const part of ["サーバーにつながりません。", "確認して許可するまで反映しません。", "理由の文", "保留しています"]) expect(text).toContain(part);
});
