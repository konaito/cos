// 持ち主の操作なしで反映してよい差分の決まり。ここに無いパス、新しいファイル、判断できない形は、持ち主を待つ。
// 判定するのは、反映する前に入っている版のこのファイル。

// サーバーのうち、bot の柵と権限の判定にも、更新の仕組みにも使わないもの。test/update-policy.test.ts が、柵のコードから読み込まれていないことを確かめる。
export const AUTO_SERVER = ["app", "events", "images", "kept", "ledger", "links", "models", "notice", "records", "replay", "slots"];

const AUTO = [
  /^README\.md$/,
  /^LICENSE$/,
  /^config\.example\.json$/,
  /^bun\.lock$/,
  /^docs\/.+\.(md|png|jpe?g|webp|gif|svg)$/,
  /^src\/web\/.+\.(tsx?|css|html|md|svg|png|jpe?g|webp|ico|woff2)$/,
  /^src\/site\/.+\.ts$/,
  /^test\/.+\.(tsx?|jsonl?|md)$/,
  new RegExp(`^src/server/(${AUTO_SERVER.join("|")})\\.ts$`),
];

// Claude Code が読む指示と定義、ビルドや試験が自分で探して動かす設定。
const STEERS = /(^|\/)(\.[^/]*|(claude|claude\.local|agents)\.md|[^/]+\.config\.[^/]+)(\/|$)/i;
// package.json で自動にする欄と、そこに書いてよい版の形。URL、git、file: は判断しない。
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies"];
const VERSION = /^(\^|~|>=|<=|>|<|=)?\d+(\.(\d+|x|\*)){0,2}(-[\w.-]+)?(\+[\w.-]+)?$/;

export type Change = { status: string; path: string; oldMode: string; newMode: string };
// 反映する前の版と後の版の中身。読めなければ undefined。
export type Read = (side: "old" | "new", path: string) => string | undefined;

function onlyDependencies(before: string | undefined, after: string | undefined): boolean {
  try {
    const [old, next] = [before, after].map((text) => JSON.parse(text!) as Record<string, unknown>);
    for (const field of DEPENDENCY_FIELDS) {
      const versions = Object.values((next![field] ?? {}) as Record<string, unknown>);
      if (!versions.every((version) => typeof version === "string" && VERSION.test(version))) return false;
      delete old![field];
      delete next![field];
    }
    return Bun.deepEquals(old, next, true);
  } catch {
    return false;
  }
}

// CSS の @plugin と @config は、指した TypeScript をビルドの時に動かす。
const loaders = (css: string | undefined) => (css ?? "").match(/@(plugin|config)\b[^;{]*/g)?.join("\n") ?? "";

function allowed({ status, path, oldMode, newMode }: Change, read: Read): boolean {
  // 普通のファイルの中身の変更と削除だけ。追加、改名、実行権やリンクへの変更は待つ。
  if (!(status === "M" && oldMode === "100644" && newMode === "100644") && !(status === "D" && oldMode === "100644")) return false;
  if (path === "package.json") return status === "M" && onlyDependencies(read("old", path), read("new", path));
  if (STEERS.test(path) || !AUTO.some((pattern) => pattern.test(path))) return false;
  if (path.endsWith(".css") && status === "M") {
    const [before, after] = [read("old", path), read("new", path)];
    return before !== undefined && after !== undefined && loaders(before) === loaders(after);
  }
  return true;
}

export const waitingPaths = (changes: Change[], read: Read): string[] => changes.filter((change) => !allowed(change, read)).map((change) => change.path);
