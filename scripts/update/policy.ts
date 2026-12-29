// 持ち主の操作なしで反映してよい差分の決まり。ここに無いパス、ADDABLE の外の新しいファイル、判断できない形は、持ち主を待つ。
// 判定するのは、反映する前に入っている版のこのファイル。

// bot の柵のコードも、持ち主の確認なしで入れ替わる。防げなくなることは docs/design.md の「自動の更新と柵」。
// 名前を ASCII に絞るのは、Mac が別の文字を同じ名前と見て、待つファイルを上書きできるため。
const SERVER = /^src\/server\/([\w-]+\/)*[\w-]+\.ts$/;
const SHARED = /^src\/shared\/([\w-]+\/)*[\w-]+\.ts$/;
// 新しいファイルを足せる場所と名前。拡張子は AUTO で見る。
const ADDABLE = [SERVER, SHARED, /^(test|src\/web)\/([\w.-]+\/)*[\w.-]+$/];
// 足すと、bun とビルドが読む設定か、package.json の依存より先に読み込む部品になる名前。
const RESOLVES = /(^|\/)(node_modules\/|package\.json$|[jt]sconfig[^/]*\.json$)/i;
// 更新役が src/server/ と src/shared/ から読み込むファイル。増えたら test/update-policy.test.ts が落ちる。
const UPDATER_READS = ["src/server/updatefiles.ts"];
const AUTO = [
  SERVER,
  SHARED,
  /^README\.md$/,
  /^LICENSE$/,
  /^config\.example\.json$/,
  /^docs\/.+\.(md|png|jpe?g|webp|gif|svg)$/,
  /^src\/web\/.+\.(tsx?|css|html|md|svg|png|jpe?g|webp|ico|woff2)$/,
  /^src\/site\/.+\.ts$/,
  /^test\/.+\.(tsx?|jsonl?|md)$/,
];

// Claude Code が読む指示と定義、ビルドや試験が自分で探して動かす設定。
const STEERS = /(^|\/)(\.[^/]*|(claude|claude\.local|agents)\.md|[^/]+\.config\.[^/]+)(\/|$)/i;
// package.json と bun.lock で自動にする欄と、そこに書いてよい版の形。URL、git、file: は判断しない。
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies"];
const VERSION = /^(\^|~|>=|<=|>|<|=)?\d+(\.(\d+|x|\*)){0,2}(-[\w.-]+)?(\+[\w.-]+)?$/;
const EXACT = /^\d+\.\d+\.\d+(-[\w.-]+)?(\+[\w.-]+)?$/;
const JSON_STRING = /"(?:[^"\\]|\\.)*"/.source;

export type Change = { status: string; path: string; oldMode: string; newMode: string };
// 反映する前の版と後の版の中身。読めなければ undefined。
export type Read = (side: "old" | "new", path: string) => string | undefined;

type Entries = Record<string, unknown>;

const isEntries = (value: unknown): value is Entries => typeof value === "object" && value !== null && !Array.isArray(value);
const keyCount = (node: unknown): number =>
  typeof node === "object" && node !== null ? Object.values(node).reduce<number>((sum, child) => sum + keyCount(child), Array.isArray(node) ? 0 : Object.keys(node).length) : 0;

// JSON（bun.lock にある末尾のコンマは許す）を読む。同じ鍵が2つある文は読まない。JSON.parse は後の値を使い、bun は先の値を使うことがある。
function readStrict(text: string | undefined): Entries | undefined {
  try {
    const plain = text!.replace(new RegExp(`(${JSON_STRING})|,(?=\\s*[}\\]])`, "g"), (_, string?: string) => string ?? "");
    const value: unknown = JSON.parse(plain);
    const written = [...plain.matchAll(new RegExp(`${JSON_STRING}(\\s*:)?`, "g"))].filter((match) => match[1] !== undefined).length;
    return isEntries(value) && written === keyCount(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

// 依存の欄の版のほかは、何も変わっていない。
function onlyDependencies(before: unknown, after: unknown): boolean {
  if (!isEntries(before) || !isEntries(after)) return false;
  const [old, next] = [{ ...before }, { ...after }];
  for (const field of DEPENDENCY_FIELDS) {
    const versions = next[field] ?? {};
    if (!isEntries(versions) || !Object.values(versions).every((version) => typeof version === "string" && VERSION.test(version))) return false;
    delete old[field];
    delete next[field];
  }
  return Bun.deepEquals(old, next, true);
}

// bun.lock の packages の1件が、既定の取得先（2番目が空）から、鍵と同じ名前の版をハッシュ付きで取る形。
function fromRegistry(key: string, entry: unknown): boolean {
  if (!Array.isArray(entry) || entry.length !== 4) return false;
  const [spec, source, meta, integrity] = entry as unknown[];
  // 鍵は、親の名前を / で前に付けた形がある。
  const parts = key.split("/");
  const name = parts.at(-2)?.startsWith("@") ? parts.slice(-2).join("/") : parts.at(-1)!;
  return typeof spec === "string" && spec.startsWith(`${name}@`) && EXACT.test(spec.slice(name.length + 1)) && source === "" && isEntries(meta) && typeof integrity === "string" && integrity.startsWith("sha512-");
}

function onlyRegistryPackages(before: Entries | undefined, after: Entries | undefined): boolean {
  if (!before || !after) return false;
  const { workspaces: oldSpaces, packages: old, ...oldRest } = before;
  const { workspaces: nextSpaces, packages: next, ...nextRest } = after;
  if (!Bun.deepEquals(oldRest, nextRest, true) || !isEntries(old) || !isEntries(next) || !isEntries(oldSpaces) || !isEntries(nextSpaces)) return false;
  if (![oldSpaces, nextSpaces].every((spaces) => Object.keys(spaces).join() === "") || !onlyDependencies(oldSpaces[""], nextSpaces[""])) return false;
  const same = (a: unknown, b: unknown) => Bun.deepEquals(a, b, true);
  // 既定の取得先でない物（URL、git、file: など）は、増えても減っても変わっても待つ。
  if (!Object.entries(old).every(([key, entry]) => fromRegistry(key, entry) || same(next[key], entry))) return false;
  // 前からある版は、中身（取得先、ハッシュ、bin など）が同じ物だけ。
  const known = Map.groupBy(Object.values(old), (entry) => String((entry as unknown[])[0]));
  return Object.entries(next).every(([key, entry]) => {
    if (same(old[key], entry)) return true;
    if (!fromRegistry(key, entry)) return false;
    return known.get(String((entry as unknown[])[0]))?.some((kept) => same(kept, entry)) ?? true;
  });
}

// CSS の @plugin と @config は、指した TypeScript をビルドの時に動かす。
const loaders = (css: string | undefined) => (css ?? "").match(/@(plugin|config)\b[^;{]*/g)?.join("\n") ?? "";

function allowed({ status, path, oldMode, newMode }: Change, read: Read): boolean {
  // 普通のファイルの中身の変更と削除、ADDABLE への追加だけ。ほかの追加、実行権やリンクへの変更は待つ。
  const changed = status === "M" && oldMode === "100644" && newMode === "100644";
  const deleted = status === "D" && oldMode === "100644";
  const added = status === "A" && newMode === "100644" && ADDABLE.some((pattern) => pattern.test(path)) && !RESOLVES.test(path);
  if (!changed && !deleted && !added) return false;
  // Mac は、大文字と小文字だけが違う名前を同じファイルと見る。
  if (UPDATER_READS.some((read) => read.toLowerCase() === path.toLowerCase())) return false;
  if (path === "package.json" || path === "bun.lock") {
    const [before, after] = [readStrict(read("old", path)), readStrict(read("new", path))];
    return status === "M" && (path === "bun.lock" ? onlyRegistryPackages(before, after) : onlyDependencies(before, after));
  }
  if (STEERS.test(path) || !AUTO.some((pattern) => pattern.test(path))) return false;
  if (path.endsWith(".css") && !deleted) {
    const [before, after] = [added ? "" : read("old", path), read("new", path)];
    return before !== undefined && after !== undefined && loaders(before) === loaders(after);
  }
  return true;
}

export const waitingPaths = (changes: Change[], read: Read): string[] => changes.filter((change) => !allowed(change, read)).map((change) => change.path);
