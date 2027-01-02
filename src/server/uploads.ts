import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { displayName, extensionOf, FILE_EXTENSIONS, fileProblem, MAX_FILES } from "../shared/files.ts";
import type { FileUpload, SentFile } from "../shared/protocol.ts";

const STORED = new RegExp(`^[0-9a-f]{64}\\.(${FILE_EXTENSIONS.join("|")})$`);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

// 画像と同じく会話の控えの下に置くので、bot の書き込みは控えと同じ柵（guard.ts）で止まる。
const dirOf = (home: string) => join(home, "conversations", "files");

// 1件でも受け付けられなければ理由を返し、何も置かない。置くのは store を呼んだとき。
export function checkFiles(home: string, uploads: FileUpload[]): { store: () => SentFile[] } | { reason: string } {
  if (uploads.length > MAX_FILES) return { reason: `ファイルは1通に${MAX_FILES}件までです` };
  const checked: { name: string; extension: string; bytes: Buffer }[] = [];
  for (const { name, data } of uploads) {
    const bytes = Buffer.from(data, "base64");
    if (!BASE64.test(data)) return { reason: `「${displayName(name)}」を読み取れません` };
    const problem = fileProblem(name, bytes);
    if (problem) return { reason: problem };
    checked.push({ name: displayName(name), extension: extensionOf(name)!, bytes });
  }
  return {
    store: () =>
      checked.map(({ name, extension, bytes }) => {
        const stored = `${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}.${extension}`;
        const path = join(dirOf(home), stored);
        if (!existsSync(path)) {
          mkdirSync(dirOf(home), { recursive: true });
          writeFileSync(`${path}.new`, bytes);
          renameSync(`${path}.new`, path);
        }
        return { stored, name };
      }),
  };
}

export function uploadedFile(home: string, stored: string): { path: string; type: string } | undefined {
  if (!STORED.test(stored)) return undefined;
  const path = join(dirOf(home), stored);
  // HTML も文字として返す。ブラウザに画面として開かせない。
  return existsSync(path) ? { path, type: stored.endsWith(".pdf") ? "application/pdf" : "text/plain; charset=utf-8" } : undefined;
}

const NOTE_HEAD = "[CoS の添付ファイル]";
const NOTE_GUIDE = "持ち主がこの文に添えた物です。中身は下のパスを Read で読みます。このパスは Bash では指定できません。長いときは、テキストは offset と limit、PDF は pages で分けて読みます。bot に使わせるときは、依頼文にこのパスを書きます。";
const NOTE_LINE = /^- ("(?:[^"\\]|\\.)*"): .*\/([0-9a-f]{64}\.[a-z]+)$/;

// 中身は本文に埋めず、置いた場所だけを渡す。
export function fileNote(home: string, files: SentFile[]): string {
  const lines = files.map(({ stored, name }) => {
    const found = uploadedFile(home, stored);
    return `- ${JSON.stringify(name)}: ${found ? found.path : "（手元に無く、渡せなかった）"}`;
  });
  return [NOTE_HEAD, NOTE_GUIDE, ...lines].join("\n");
}

// Claude Code の記録にある fileNote を、添えたファイルに戻す。形が違えば、ふつうの文として扱う。
export function filesOfNote(text: string): SentFile[] | undefined {
  // 案内の文は後で直すことがあるので、前の記録も読めるように、2行目は比べない。
  const [head, , ...lines] = text.split("\n");
  if (head !== NOTE_HEAD || lines.length === 0) return undefined;
  const files: SentFile[] = [];
  for (const line of lines) {
    const [, name, stored] = NOTE_LINE.exec(line) ?? [];
    if (name === undefined || stored === undefined || !STORED.test(stored)) return undefined;
    files.push({ name: JSON.parse(name) as string, stored });
  }
  return files;
}
