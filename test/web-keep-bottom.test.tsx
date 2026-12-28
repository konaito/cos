import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { useKeepBottomOnImageLoad } from "../src/web/hooks/use-keep-bottom-on-image-load.ts";

// 画面の寸法だけを持つ作り物の viewport で、画像が届いたときに末尾へ寄せるかを見る。
function setup(startsAtBottom: boolean) {
  let handlers!: ReturnType<typeof useKeepBottomOnImageLoad>;
  function Probe() {
    handlers = useKeepBottomOnImageLoad(startsAtBottom);
    return null;
  }
  renderToStaticMarkup(<Probe />);
  const viewport = {
    scrollTop: 0,
    scrollHeight: 1000,
    clientHeight: 500,
    scrollTo({ top }: { top: number }) {
      this.scrollTop = top - this.clientHeight;
    },
  };
  const event = { currentTarget: viewport } as never;
  return {
    viewport,
    scrollTo(top: number) {
      viewport.scrollTop = top;
      handlers.onScroll(event);
    },
    // 画像が届いて中身が伸び、そのあとに残る末尾までの距離を返す。
    imageLoads(height = 240) {
      viewport.scrollHeight += height;
      handlers.onLoadCapture(event);
      return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
    },
  };
}

test("末尾にいる間は、画像が届くたびに末尾へ寄せる", () => {
  const view = setup(true);
  view.scrollTo(500);
  expect(view.imageLoads()).toBe(0);
  expect(view.imageLoads()).toBe(0);
});

test("上へ動いた後は寄せず、末尾へ戻るとまた寄せる", () => {
  const view = setup(true);
  view.scrollTo(500);
  view.scrollTo(380);
  expect(view.imageLoads()).toBe(360);
  view.scrollTo(view.viewport.scrollHeight - view.viewport.clientHeight);
  expect(view.imageLoads()).toBe(0);
});

test("scroll の知らせより画像が先に届いても、上へ動かした読み手は寄せない", () => {
  const view = setup(true);
  view.scrollTo(500);
  view.viewport.scrollTop = 200;
  expect(view.imageLoads()).toBe(540);
});

test("途中を指すリンクで開いたときは寄せない", () => {
  const view = setup(false);
  view.scrollTo(200);
  expect(view.imageLoads()).toBe(540);
});
