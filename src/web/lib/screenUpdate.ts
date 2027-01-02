// 開いたままの画面が、配られている画面より古いかを見分け、読み直してよいかを決める。
// 版番号は使わない。更新は checkout、画面のファイル、サーバーの順に替わり、版と画面が食い違う間がある。

// 読み直しで失われる物、または自動の読み直しを待つ理由。
export type Hold = "unsent" | "attachments" | "carried" | "fields" | "reading" | "draft" | "running" | "page";

// 押して読み直すときに失われる物。書きかけの文は保存領域に残り、返事と待ちの文はサーバーに残る。
export const LOSSES = {
  unsent: "送り終わっていない文",
  attachments: "添えた画像とファイル",
  carried: "別の会話に戻る途中の文と画像",
  fields: "保存していない入力",
  reading: "読んでいる位置",
} as const satisfies Partial<Record<Hold, string>>;

export type Loss = keyof typeof LOSSES;

export const lossesOf = (holds: readonly Hold[]): Loss[] => holds.filter((hold): hold is Loss => hold in LOSSES);

const ASSET = /(?:src|href)="(\/assets\/[^"]+)"/g;

const screenOf = (assets: string[]) => (assets.length > 0 ? [...new Set(assets)].sort().join(" ") : undefined);

// 画面の版は、index.html が読み込むファイルの名前（中身が変わると名前が変わる）。開発用の配り方では undefined。
export const screenOfHtml = (html: string) => screenOf([...html.matchAll(ASSET)].map((match) => match[1]!));

export const screenOfPage = (page: Document) =>
  screenOf([...page.querySelectorAll('script[src^="/assets/"], link[href^="/assets/"]')].map((element) => element.getAttribute("src") ?? element.getAttribute("href")!));

export type Tried = { screen: string; at: number };

// 自動の読み直しは、同じ版へは1回だけで、間も空ける。読み直しても古いままのときに、繰り返さない。
export const AUTO_GAP_MS = 5 * 60_000;

export type Step = "none" | "offer" | "reload";

export function nextStep({
  built,
  served,
  hidden,
  holds,
  tried,
  now,
}: {
  built: string | undefined;
  served: string | undefined;
  hidden: boolean;
  holds: readonly Hold[];
  // null は、試した記録を残せないこと。繰り返しを止められないので、自動では読み直さない。
  tried: Tried | undefined | null;
  now: number;
}): Step {
  if (built === undefined || served === undefined || built === served) return "none";
  if (!hidden || holds.length > 0 || tried === null) return "offer";
  if (tried && (tried.screen === served || now - tried.at < AUTO_GAP_MS)) return "offer";
  return "reload";
}

const TRIED_KEY = "cos.screen-reload";

export function readTried(storage: () => Storage = () => sessionStorage): Tried | undefined | null {
  try {
    const raw = storage().getItem(TRIED_KEY);
    return raw === null ? undefined : (JSON.parse(raw) as Tried);
  } catch {
    return null;
  }
}

export function writeTried(tried: Tried, storage: () => Storage = () => sessionStorage): boolean {
  try {
    storage().setItem(TRIED_KEY, JSON.stringify(tried));
    return true;
  } catch {
    return false;
  }
}
