import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

// docs/ui.md のコントラストの決まりを、styles.css の値で確かめる。
const css = readFileSync(new URL("../src/web/styles.css", import.meta.url), "utf8");

type Rgba = [number, number, number, number];
type Theme = (name: string) => Rgba;

function themeOf(selector: ":root" | ".dark"): Theme {
  const block = css.split(`\n${selector} {\n`)[1]?.split("\n}")[0];
  if (!block) throw new Error(`${selector} が無い`);
  const values = new Map([...block.matchAll(/--([\w-]+): ([^;]+);/g)].map((match) => [match[1]!, match[2]!]));
  const read = (name: string): Rgba => {
    const value = values.get(name);
    const alias = value?.match(/^var\(--([\w-]+)\)$/)?.[1];
    if (alias) return read(alias);
    const hex = value?.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/);
    if (!hex) throw new Error(`${selector} の --${name} が #rrggbb でない: ${value}`);
    const [r, g, b] = [0, 2, 4].map((at) => parseInt(hex[1]!.slice(at, at + 2), 16));
    return [r!, g!, b!, hex[2] ? parseInt(hex[2], 16) / 255 : 1];
  };
  return read;
}

const over = ([r, g, b, a]: Rgba, [R, G, B]: Rgba): Rgba => [r * a + R * (1 - a), g * a + G * (1 - a), b * a + B * (1 - a), 1];

const luminance = ([r, g, b]: Rgba) =>
  [r, g, b]
    .map((channel) => channel / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, index) => sum + c * [0.2126, 0.7152, 0.0722][index]!, 0);

function ratio(a: Rgba, b: Rgba): number {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high! + 0.05) / (low! + 0.05);
}

// 半透明の地は、下から順に重ねる。
const surface = (theme: Theme, layers: string[]) => layers.slice(1).reduce((under, name) => over(theme(name), under), theme(layers[0]!));

const SURFACES = [
  ["background"],
  ["card"],
  ["muted"],
  ["sidebar"],
  ["background", "accent"],
  ["background", "secondary"],
  ["muted", "accent"],
  ["sidebar", "accent"],
  ["sidebar", "sidebar-active"],
];

// お知らせの丸と、開いた窓の箱の地。
const NOTICES = ["background", "sidebar", "popover"].flatMap((under) => ["warning-muted", "destructive-muted"].map((tint) => [under, tint]));

const TEXT: [string, string[][]][] = [
  ["foreground", [...SURFACES, ...NOTICES]],
  ["muted-foreground", SURFACES],
  ["primary-foreground", [["primary"], ["primary-hover"]]],
  ["foreground", [["selection"]]],
  ["link", [["background"], ["card"], ["muted"]]],
  ["destructive", [["background"], ["card"], ["background", "destructive-muted"]]],
];

const PARTS: [string, string[][]][] = [
  ["border-strong", [["background"], ["card"], ["sidebar"]]],
  ["ring", [...SURFACES, ["card", "accent"]]],
  ["icon-success", [["background"], ["card"], ["muted"], ["sidebar", "sidebar-active"]]],
  ["icon-bot", [["background"], ["card"], ["sidebar"]]],
  ["icon-waiting", [["background"], ["sidebar"], ["sidebar", "sidebar-active"], ["background", "warning-muted"], ["sidebar", "warning-muted"], ["popover", "warning-muted"]]],
  ["icon-failed", [["sidebar"], ["sidebar", "sidebar-active"], ["background", "destructive-muted"], ["sidebar", "destructive-muted"], ["popover", "destructive-muted"]]],
  ["icon-review", [["sidebar"], ["sidebar", "sidebar-active"]]],
];

for (const selector of [":root", ".dark"] as const) {
  const theme = themeOf(selector);
  const failures = (pairs: [string, string[][]][], need: number) =>
    pairs.flatMap(([color, surfaces]) =>
      surfaces.flatMap((layers) => {
        const under = surface(theme, layers);
        const measured = ratio(over(theme(color), under), under);
        return measured < need ? [`${color} on ${layers.join("+")}: ${measured.toFixed(2)} < ${need}`] : [];
      }),
    );

  test(`${selector} の文字は 4.5:1 以上`, () => expect(failures(TEXT, 4.5)).toEqual([]));
  test(`${selector} の強い枠、フォーカスの輪、状態の印は 3:1 以上`, () => expect(failures(PARTS, 3)).toEqual([]));
}

const isGray = (hex: string) => /^#([0-9a-f]{2})\1\1([0-9a-f]{2})?$/i.test(hex) || /^#([0-9a-f])\1\1[0-9a-f]?$/i.test(hex);

test("アイコン以外の色の変数は、彩度が 0", () => {
  const colored = [...css.matchAll(/^\s*--([\w-]+): ([^;]+);/gm)]
    .filter(([, name]) => !name!.startsWith("icon-"))
    .flatMap(([, name, value]) => (value!.match(/#[0-9a-f]+\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\([^)]*\)/gi) ?? []).filter((color) => !isGray(color)).map((color) => `--${name}: ${color}`));
  expect(colored).toEqual([]);
});

test("画面のコードに、色の直接の指定が無い", () => {
  const web = new URL("../src/web/", import.meta.url);
  const direct = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b|\b(?:rgba?|hsla?|hwb|oklab|oklch)\(|\b(?:text|bg|border|ring|outline|fill|stroke|decoration|caret|accent|shadow|from|via|to)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\d+/gi;
  const found = readdirSync(web, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.(tsx?|css|html)$/.test(file) && file !== "styles.css")
    .flatMap((file) => (readFileSync(new URL(file, web), "utf8").match(direct) ?? []).filter((color) => !isGray(color)).map((color) => `${file}: ${color}`));
  expect(found).toEqual([]);
});

const source = (path: string) => readFileSync(new URL(`../src/web/${path}`, import.meta.url), "utf8");

test("文字を打つ欄の枠は、ふだんもフォーカス中も同じ変数", () => {
  for (const path of ["components/ui/input.tsx", "components/assistant-ui/elements/thread.aui.tsx"]) {
    expect(source(path)).toContain("border-border-subtle");
    expect(source(path)).toMatch(/focus-visible\]?:border-field-focus/);
  }
  expect(css).toContain(':focus-visible:not([tabindex="-1"], .aui-composer-input, [data-slot="input"])');
});

test("画面のコードの枠は、本文の色を使わない", () => {
  const web = new URL("../src/web/", import.meta.url);
  const dark = readdirSync(web, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".tsx"))
    .flatMap((file) => (source(file).match(/\bborder-(?:current|foreground|input)\b/g) ?? []).map((name) => `${file}: ${name}`));
  expect(dark).toEqual([]);
});

test("浮く物の影に、枠と重なる輪が無い", () => {
  const shadows = [...css.matchAll(/--shadow-floating: ([^;]+);/g)].map((match) => match[1]!);
  expect(shadows).toHaveLength(2);
  expect(shadows.filter((shadow) => /(^|, )0 0 0 \d/.test(shadow))).toEqual([]);
});
