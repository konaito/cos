// 返事の本文にある、手元の画像の絶対パスを扱う。配ってよいかはサーバーが決めるので、ここでは形だけを見る。

const STOP = "\\s\"'`<>()\\[\\]{}|*（）「」『』【】〈〉《》［］｛｝、。，：；！？";
// 前が英数字や : / ~ なら、URL か相対パスの途中なので拾わない。
const IN_TEXT = new RegExp(`(?<![\\w.~:/-])/(?!/)[^${STOP}]*?\\.(?:png|jpe?g|gif|webp|svg)(?![\\w/-]|\\.\\w)`, "gi");
const WHOLE = /^\/(?!\/|api\/)[^?#]*\.(?:png|jpe?g|gif|webp|svg)$/i;

export const fileUrl = (path: string) => `/api/files?path=${encodeURIComponent(path)}`;

export function localImagePaths(text: string): string[] {
  return [...new Set(text.match(IN_TEXT) ?? [])];
}

// Markdown のリンクと画像の宛先が手元の画像なら、サーバーから読む URL に替える。
export function localImageHref(href: string | undefined): string | undefined {
  if (href === undefined) return href;
  let path = href;
  try {
    path = decodeURI(href);
  } catch {
    // % がそのまま名前に入っている
  }
  return WHOLE.test(path) ? fileUrl(path) : href;
}
