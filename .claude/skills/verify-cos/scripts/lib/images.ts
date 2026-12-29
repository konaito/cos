import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeSeed } from "../seed.ts";
import { REPO, type State } from "./place.ts";
import { Run } from "./run.ts";
import { probe } from "./browser.ts";

const IMAGES_ID = "c-seed-images";
const LOCAL_IMAGES = probe<Shown>(`[...document.querySelectorAll('[data-part="local-image"]')].map((e) => ({ name: e.querySelector("figcaption").textContent, state: e.dataset.state, width: e.querySelector("img").naturalWidth }))`);
type Shown = Array<{ name: string; state: string; width: number }>;

// bot が作業の置き場に作った画像と、そのパスを書いた過去の返事を置いて、開く。
export async function openImages(run: Run, local: State): Promise<Shown> {
  const dir = join(local.home, "space", "work", "verify");
  mkdirSync(dir, { recursive: true });
  const png = join(dir, "compare.png");
  const svg = join(dir, "icon.svg");
  cpSync(join(REPO, "src", "web", "public", "apple-touch-icon.png"), png);
  writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="400"><rect width="800" height="400" fill="#000"/><rect x="800" width="800" height="400" fill="#fff"/></svg>');
  const text = ["比較画像：", "", `- \`${png}\``, `- [大きい方](${svg})`, `- 置き場の外 ${join(local.home, "space", "none.png")}`].join("\n");
  const at = new Date().toISOString();
  writeSeed(local.home, {
    id: IMAGES_ID,
    title: "画像を見せて",
    lastStatus: "done",
    events: [
      { kind: "user", text: "画像を見せて", seq: 1, at },
      { kind: "text", text, seq: 2, at },
      { kind: "run_finished", status: "done", durationMs: 1, seq: 3, at },
    ],
  });
  await run.openConversation(IMAGES_ID);
  return run.browser.until("画像の読み込み", LOCAL_IMAGES, (value) => value.length === 2 && value.every((image) => image.state === "shown"));
}
