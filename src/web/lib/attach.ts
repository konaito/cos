import { displayName, extensionOf, fileProblem, nameProblem } from "../../shared/files.ts";
import { IMAGE_TYPES, MAX_IMAGE_BYTES, MAX_IMAGE_EDGE, type ImageUpload } from "../../shared/protocol.ts";
import type { FileRef } from "../model/timeline.ts";

// src は、データの URL。
export type DraftImage = { name: string; src: string };

// これより大きいファイルは、読み込む前に断る。
const MAX_SOURCE_BYTES = 30_000_000;

export function uploadOf(src: string): ImageUpload {
  const [head = "", data = ""] = src.split(",", 2);
  return { mediaType: head.slice("data:".length, head.indexOf(";")), data };
}

export function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export const isImage = (file: { type: string }) => file.type.startsWith("image/");
// ブラウザは .md などの type を空にするので、ファイルは名前の拡張子で見る。
export const isAttachable = (file: { name: string; type: string }) => isImage(file) || extensionOf(file.name) !== undefined;

// 貼り付けで添えるファイル。undefined なら、ふだんの文字の貼り付けに任せる。
// 表の計算のソフトは、写した範囲の文字と一緒にその絵も載せるので、文字があれば文字を取る。Finder で写したファイルは、文字が名前だけになる。
export function pastedFiles<T extends { name: string; type: string }>(files: T[], text: string): T[] | undefined {
  if (files.length === 0) return undefined;
  if (text.trim() === "") return files;
  const names = new Set(files.map((file) => file.name));
  const onlyNames = text.trim().split(/[\r\n]+/).every((line) => names.has(line));
  return onlyNames && files.some(isAttachable) ? files : undefined;
}

// ドロップした元が file: の URL を渡したときだけ、そのパスが分かる。名前から場所を推し量ることはしない。
export function filePaths(uriList: string): string[] {
  return uriList.split(/[\r\n]+/).flatMap((line) => {
    if (!line.startsWith("file:")) return [];
    try {
      const { hostname, pathname } = new URL(line);
      // /.file/id= は macOS のファイルの参照で、パスではない。
      if ((hostname !== "" && hostname !== "localhost") || pathname.startsWith("/.file/")) return [];
      return [decodeURIComponent(pathname)];
    } catch {
      return [];
    }
  });
}

// 1行に1つ置くので、空白を含むパスも切れ目が分かる。
export function withPaths(draft: string, paths: string[]): string {
  const head = draft === "" || draft.endsWith("\n") ? draft : `${draft}\n`;
  return `${head}${paths.join("\n")}`;
}

export function fittedSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function encode(bitmap: ImageBitmap, type: string): Promise<Blob | null> {
  const canvas = document.createElement("canvas");
  Object.assign(canvas, fittedSize(bitmap.width, bitmap.height));
  const context = canvas.getContext("2d")!;
  // JPEG には透明が無いので、黒くならないよう白を敷く。
  if (type === "image/jpeg") {
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob(resolve, type, 0.9));
}

// 送れる形にする。大きい画像は縮め、送れない画像は理由を投げる。
export async function prepareImage(file: File): Promise<DraftImage> {
  const name = file.name || "画像";
  if (!Object.hasOwn(IMAGE_TYPES, file.type)) throw new Error(`「${name}」は添えられません。対応している画像形式は PNG、JPEG、GIF、WebP です`);
  if (file.size > MAX_SOURCE_BYTES) throw new Error(`「${name}」は大きすぎます（${MAX_SOURCE_BYTES / 1_000_000}MBまで）`);
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error(`「${name}」を画像として読めません`);
  });
  try {
    if (file.size <= MAX_IMAGE_BYTES && Math.max(bitmap.width, bitmap.height) <= MAX_IMAGE_EDGE) return { name, src: await dataUrl(file) };
    // 縮めると GIF の動きが消えるので、黙って変えない。
    if (file.type === "image/gif") throw new Error(`「${name}」は大きすぎます（GIF は長辺${MAX_IMAGE_EDGE}px・${MAX_IMAGE_BYTES / 1_000_000}MBまで）`);
    for (const type of [file.type, "image/jpeg"]) {
      const blob = await encode(bitmap, type);
      if (blob && blob.size <= MAX_IMAGE_BYTES) return { name, src: await dataUrl(blob) };
    }
    throw new Error(`「${name}」は縮小しても${MAX_IMAGE_BYTES / 1_000_000}MBを超えます`);
  } finally {
    bitmap.close();
  }
}

// 送れる形にする。送れないファイルは、読み込めた分も含めて理由を投げる。
export async function prepareFile(file: File): Promise<FileRef> {
  const early = nameProblem(file.name, file.size);
  if (early) throw new Error(early);
  const bytes = await file.arrayBuffer().catch(() => {
    throw new Error(`「${displayName(file.name)}」を読み込めません`);
  });
  const problem = fileProblem(file.name, new Uint8Array(bytes));
  if (problem) throw new Error(problem);
  return { name: displayName(file.name), src: await dataUrl(new Blob([bytes], { type: extensionOf(file.name) === "pdf" ? "application/pdf" : "text/plain" })) };
}
