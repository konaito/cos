import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SidebarProvider } from "../src/web/components/ui/sidebar.tsx";
import { UpdateStatus } from "../src/web/app/UpdateStatus.tsx";
import { AUTO_GAP_MS, lossesOf, nextStep, readTried, screenOfHtml, writeTried, type Hold, type Tried } from "../src/web/lib/screenUpdate.ts";
import { handoffs } from "../src/web/model/handoff.ts";

const html = (name: string) => `<head><script type="module" crossorigin src="/assets/index-${name}.js"></script><link rel="stylesheet" crossorigin href="/assets/index-${name}.css"></head>`;

test("画面の版は、index.html が読むファイルの名前で見分ける", () => {
  expect(screenOfHtml(html("a"))).toBe("/assets/index-a.css /assets/index-a.js");
  expect(screenOfHtml(html("a"))).not.toBe(screenOfHtml(html("b")));
  // スタイルだけが変わった版も、新しい版。
  expect(screenOfHtml(html("a").replace("a.css", "b.css"))).not.toBe(screenOfHtml(html("a")));
  // 開発用の配り方と、ビルドの途中の返事では、分からない。
  expect(screenOfHtml('<script type="module" src="/main.tsx"></script>')).toBeUndefined();
});

const base = { built: "a", served: "b", hidden: true, holds: [] as Hold[], tried: undefined as Tried | undefined | null, now: 10 * AUTO_GAP_MS };

test("隠れていて失う物が無いときだけ、自分で読み直す", () => {
  expect(nextStep(base)).toBe("reload");
  expect(nextStep({ ...base, served: "a" })).toBe("none");
  expect(nextStep({ ...base, served: undefined })).toBe("none");
  expect(nextStep({ ...base, built: undefined })).toBe("none");
  expect(nextStep({ ...base, hidden: false })).toBe("offer");
  for (const hold of ["unsent", "attachments", "carried", "fields", "reading", "draft", "running", "page"] as const) {
    expect(nextStep({ ...base, holds: [hold] })).toBe("offer");
  }
});

test("読み直しても古いままでも、繰り返し読み直さない", () => {
  const kept = new Map<string, string>();
  const storage = () => ({ getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) }) as Storage;
  // キャッシュで古い画面が返り続けると、built は a のまま。読み直すたびに、同じ判定をやり直す。
  const check = (served: string, now: number) => {
    const step = nextStep({ ...base, served, now, tried: readTried(storage) });
    if (step === "reload") writeTried({ screen: served, at: now }, storage);
    return step;
  };
  const start = base.now;
  expect(check("b", start)).toBe("reload");
  for (let index = 1; index <= 50; index++) expect(check("b", start + index * AUTO_GAP_MS)).toBe("offer");
  // 版が行き来しても、間を空けないうちは読み直さない。
  expect(check("c", start + 1000)).toBe("offer");
  expect(check("c", start + AUTO_GAP_MS)).toBe("reload");
});

test("試した記録を残せないときは、自分では読み直さない", () => {
  const broken = () => {
    throw new Error("使えない");
  };
  expect(readTried(broken)).toBeNull();
  expect(writeTried({ screen: "b", at: 0 }, broken)).toBe(false);
  expect(nextStep({ ...base, tried: null })).toBe("offer");
});

test("押して読み直すときに挙げるのは、失われる物だけ", () => {
  expect(lossesOf(["draft", "running", "page"])).toEqual([]);
  expect(lossesOf(["unsent", "draft", "attachments"])).toEqual(["unsent", "attachments"]);
});

test("渡し先が受け取っていない文と画像は、このページの中にしか無い", () => {
  expect(handoffs.pending()).toBe(false);
  handoffs.giveBack("c-screen-update", { text: "戻る文", images: [], files: [] });
  expect(handoffs.pending()).toBe(true);
  handoffs.take("c-screen-update");
  expect(handoffs.pending()).toBe(false);
});

test("古いサーバーでも、新しい画面の知らせは出る", () => {
  const screen = { losses: () => [], reload: () => {} };
  const markup = renderToStaticMarkup(
    <SidebarProvider defaultOpen>
      <UpdateStatus update={undefined} screen={screen} place="sidebar" />
    </SidebarProvider>,
  );
  expect(markup).toContain('data-status="screen"');
});
