// 画像のほかに添えられるファイル。CoS が Read で中身を読める形式に限る。
const TEXT_EXTENSIONS = ["txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "log", "yaml", "yml", "xml", "html", "htm"] as const;
export const FILE_EXTENSIONS: readonly string[] = [...TEXT_EXTENSIONS, "pdf"];

// 1通に添える数。画像とは別に数える。
export const MAX_FILES = 5;
// codex の CoS が読める大きさ（runtimes/codex-tools.ts の READ_LIMIT_BYTES）に合わせる。
export const MAX_TEXT_BYTES = 5_000_000;
// 5件と画像5枚を base64 にしても、サーバーの本文の上限（Bun の既定の128MB）に収まる大きさ。
export const MAX_PDF_BYTES = 10_000_000;

export const SUPPORTED_FILES = `添えられるのは、画像（PNG、JPEG、GIF、WebP）、UTF-8 のテキスト（${TEXT_EXTENSIONS.map((each) => `.${each}`).join("、")}）、PDF です`;

const NAME_LIMIT = 200;

export function extensionOf(name: string): string | undefined {
  const found = /\.([^./\\]+)$/.exec(name)?.[1]?.toLowerCase();
  return found !== undefined && FILE_EXTENSIONS.includes(found) ? found : undefined;
}

// 元の名前は、画面と CoS に見せるためだけに使う。パスの区切りと、改行などの制御文字は残さない。
export function displayName(name: string): string {
  const base = name.split(/[/\\]/).at(-1)!.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim();
  const points = [...base];
  if (points.length <= NAME_LIMIT) return base || "ファイル";
  const extension = extensionOf(base);
  return `${points.slice(0, NAME_LIMIT).join("")}…${extension ? `.${extension}` : ""}`;
}

export const sizeLimitOf = (extension: string) => (extension === "pdf" ? MAX_PDF_BYTES : MAX_TEXT_BYTES);

// 名前と大きさだけで分かる理由。画面は、中身を読み込む前にこれで断る。
export function nameProblem(name: string, size: number): string | undefined {
  const shown = displayName(name);
  const extension = extensionOf(name);
  if (!extension) return `「${shown}」は添えられません。${SUPPORTED_FILES}`;
  if (size === 0) return `「${shown}」は空なので添えられません`;
  const limit = sizeLimitOf(extension);
  if (size > limit) return `「${shown}」は大きすぎます（${extension === "pdf" ? "PDF" : "テキスト"}は${limit / 1_000_000}MBまで）`;
  return undefined;
}

export function fileProblem(name: string, bytes: Uint8Array): string | undefined {
  const known = nameProblem(name, bytes.length);
  if (known) return known;
  const shown = displayName(name);
  if (extensionOf(name) === "pdf") return new TextDecoder("latin1").decode(bytes.subarray(0, 5)) === "%PDF-" ? undefined : `「${shown}」の中身が PDF ではありません`;
  const refused = `「${shown}」は UTF-8 のテキストではないので添えられません。UTF-8 で保存し直してください`;
  if (bytes.includes(0)) return refused;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return undefined;
  } catch {
    return refused;
  }
}
