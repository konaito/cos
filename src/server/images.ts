import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IMAGE_TYPES, MAX_IMAGE_BYTES, MAX_IMAGES, type ImageType, type ImageUpload } from "../shared/protocol.ts";

const NAME = /^[0-9a-f]{64}\.(png|jpg|gif|webp)$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

// 会話の控えの下に置くので、bot の書き込みは控えと同じ柵（guard.ts）で止まる。
const dirOf = (home: string) => join(home, "conversations", "images");

type ImageBlock = { type: "image"; source: { type: "base64"; media_type: ImageType; data: string } };

const typeOf = (name: string): ImageType => (Object.keys(IMAGE_TYPES) as ImageType[]).find((type) => name.endsWith(`.${IMAGE_TYPES[type]}`))!;
const isImageType = (type: string): type is ImageType => Object.hasOwn(IMAGE_TYPES, type);

// 中身の先頭を見て、名乗った形式かを確かめる。合わない画像が記録に入ると、その会話は続きのたびに API に断られる。
export function looksLike(type: ImageType, bytes: Buffer): boolean {
  const head = bytes.subarray(0, 12).toString("latin1");
  if (type === "image/png") return head.startsWith("\x89PNG\r\n\x1a\n");
  if (type === "image/jpeg") return head.startsWith("\xff\xd8\xff");
  if (type === "image/gif") return head.startsWith("GIF87a") || head.startsWith("GIF89a");
  return head.startsWith("RIFF") && head.slice(8) === "WEBP";
}

function store(home: string, type: ImageType, bytes: Buffer): string {
  const name = `${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}.${IMAGE_TYPES[type]}`;
  const path = join(dirOf(home), name);
  if (!existsSync(path)) {
    mkdirSync(dirOf(home), { recursive: true });
    writeFileSync(`${path}.new`, bytes);
    renameSync(`${path}.new`, path);
  }
  return name;
}

// Claude Code の記録にある画像を置く。大きさは見ない（ターミナルで貼った分もある）。
export function keepImage(home: string, mediaType: string, data: string): string | undefined {
  if (!isImageType(mediaType)) return undefined;
  const bytes = Buffer.from(data, "base64");
  return looksLike(mediaType, bytes) ? store(home, mediaType, bytes) : undefined;
}

// 1枚でも受け付けられなければ、1枚も置かずに理由を返す。黙って減らさない。
export function keepUploads(home: string, uploads: ImageUpload[]): { names: string[] } | { reason: string } {
  if (uploads.length > MAX_IMAGES) return { reason: `画像は1通に${MAX_IMAGES}枚までです` };
  const checked: { type: ImageType; bytes: Buffer }[] = [];
  for (const { mediaType, data } of uploads) {
    if (!isImageType(mediaType)) return { reason: "対応している画像形式は PNG、JPEG、GIF、WebP だけです" };
    if (Buffer.byteLength(data, "base64") > MAX_IMAGE_BYTES) return { reason: `画像は1枚${MAX_IMAGE_BYTES / 1_000_000}MBまでです` };
    const bytes = Buffer.from(data, "base64");
    if (!BASE64.test(data) || !looksLike(mediaType, bytes)) return { reason: "画像の中身が、指定された形式と違います" };
    checked.push({ type: mediaType, bytes });
  }
  return { names: checked.map(({ type, bytes }) => store(home, type, bytes)) };
}

export function imageFile(home: string, name: string): { path: string; type: ImageType } | undefined {
  if (!NAME.test(name)) return undefined;
  const path = join(dirOf(home), name);
  return existsSync(path) ? { path, type: typeOf(name) } : undefined;
}

export function imageBlock(home: string, name: string): ImageBlock | undefined {
  const found = imageFile(home, name);
  return found && { type: "image", source: { type: "base64", media_type: found.type, data: readFileSync(found.path).toString("base64") } };
}
