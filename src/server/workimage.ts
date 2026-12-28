import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, sep } from "node:path";
import type { ImageType } from "../shared/protocol.ts";
import { looksLike } from "./images.ts";

export const MAX_WORK_IMAGE_BYTES = 20_000_000;

type ServedType = ImageType | "image/svg+xml";

const TYPES: Record<string, ServedType> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml" };

// XML 宣言、コメント、DOCTYPE を読み飛ばした最初の要素が svg かを見る。
function looksLikeSvg(bytes: Buffer): boolean {
  let rest = bytes.toString("utf8").trimStart();
  for (;;) {
    const end = rest.startsWith("<?") ? "?>" : rest.startsWith("<!--") ? "-->" : rest.startsWith("<!") ? ">" : undefined;
    if (!end) return /^<svg[\s/>]/.test(rest);
    const at = rest.indexOf(end);
    if (at < 0) return false;
    rest = rest.slice(at + end.length).trimStart();
  }
}

// bot が作業の置き場に作った画像だけを読む。`..` とシンボリックリンクは、たどった先の実体が置き場の中かで判定する。
export function workImage(root: string, path: string): { bytes: Buffer; type: ServedType } | undefined {
  if (!isAbsolute(path)) return undefined;
  try {
    const real = realpathSync(path);
    if (!real.startsWith(realpathSync(root) + sep)) return undefined;
    const type = TYPES[extname(real).toLowerCase()];
    const stat = statSync(real);
    if (!type || !stat.isFile() || stat.size > MAX_WORK_IMAGE_BYTES) return undefined;
    // 確かめた中身と返す中身が同じになるように、読むのは1回にする。
    const bytes = readFileSync(real);
    return (type === "image/svg+xml" ? looksLikeSvg(bytes) : looksLike(type, bytes)) ? { bytes, type } : undefined;
  } catch {
    return undefined;
  }
}
