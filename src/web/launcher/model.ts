import type { ConversationSummary } from "../../shared/protocol.ts";

export const NEW_ROW = "new";
// 入れ替わって描かれてから、この時間が過ぎるまで、先頭の会話は Enter の送り先にしない。見て気付くのに要る時間（200〜300ms）に余裕を足した。
export const ARM_MS = 500;
const ROWS_BELOW = 5;

export type Judged = { key: string; best?: string; near: string[] };
export type Row = { id: string; kind: "new" } | { id: string; kind: "thread"; thread: ConversationSummary; best: boolean };

const normalize = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]+/gu, "");

// 送り先の判定に響かない違い（末尾の句読点と空白、全角と半角）をそろえる。これが同じ文には、同じ判定を使う。
export const judgeKey = (text: string) => text.normalize("NFKC").trim().replace(/[\s。、.,!?]+$/u, "");

export const PAUSE_DONE_MS = 300;
export const PAUSE_UNSURE_MS = 700;
export const PAUSE_OPEN_MS = 1_500;
const SENTENCE_MARK = /[。.!?]$/u;
const OPEN_END = /(について|として|によって|に対して|から|ので|[をにへがはとのもや、,・:(「])$/u;
// 「て」「した」「ない」は文の途中にも出る。短く待つと呼び出しが増えるので、ここには入れない。
const DONE_END = /(ください|ほしい|たい|ます|です|ますか|ですか)$/u;

// 打ち終わっていそうな文ほど、短い間で判定を始める。続きがありそうな所では、長く待つ。
export function pauseFor(text: string): number {
  const end = text.normalize("NFKC").trim();
  if (SENTENCE_MARK.test(end)) return PAUSE_DONE_MS;
  if (OPEN_END.test(end)) return PAUSE_OPEN_MS;
  return DONE_END.test(end) ? PAUSE_DONE_MS : PAUSE_UNSURE_MS;
}

// ひらがなだけの2字は、どの文にもあるので数えない。
function grams(text: string): Set<string> {
  const chars = [...normalize(text)];
  return new Set(chars.slice(1).map((char, index) => chars[index] + char).filter((pair) => !/^[\p{Script=Hiragana}ー]+$/u.test(pair)));
}

export function titleMatches(input: string, threads: ConversationSummary[]): ConversationSummary[] {
  const needle = normalize(input);
  if (needle.length < 2) return [];
  const wanted = grams(input);
  return threads
    .map((thread) => {
      const shared = [...grams(thread.title)].filter((pair) => wanted.has(pair)).length;
      const contained = normalize(thread.title).includes(needle);
      return { thread, score: contained ? Infinity : shared >= 2 ? shared : 0 };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .map(({ thread }) => thread);
}

// 別の文への判定は、下に残して見せるだけにして、先頭にはしない。
export function rowsFor(input: string, threads: ConversationSummary[], judged: Judged | undefined, picked: string | undefined): Row[] {
  const text = input.trim();
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const best = text !== "" && judged?.key === judgeKey(text) ? judged.best : undefined;
  const earlier = text === "" ? [] : [judged?.best, ...(judged?.near ?? [])];
  const below = [...new Set([...earlier, ...titleMatches(text, threads).map((thread) => thread.id)])].filter((id) => id !== undefined && id !== best && byId.has(id)).slice(0, ROWS_BELOW) as string[];
  if (picked !== undefined && picked !== best && byId.has(picked) && !below.includes(picked)) below.push(picked);
  const threadRow = (id: string): Row => ({ id, kind: "thread", thread: byId.get(id)!, best: id === best });
  return [...(best !== undefined && byId.has(best) ? [threadRow(best)] : []), { id: NEW_ROW, kind: "new" }, ...below.map(threadRow)];
}

// 画面で色の付いた行が、そのまま Enter の送り先になる。
export function selectedRow(rows: Row[], picked: string | undefined, armed: string | undefined): string {
  if (picked !== undefined && rows.some((row) => row.id === picked)) return picked;
  const [top] = rows;
  return top?.kind === "thread" && top.id === armed ? top.id : NEW_ROW;
}

type Pressed = { key: string; keyCode: number; isComposing: boolean; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean };
export type Action = { name: "send"; row: string } | { name: "move"; step: 1 | -1 } | { name: "close" };

// 変換中のキーは、どれも入力メソッドの物。229 は、WebKit が変換を確定するキーに isComposing を立てないことがあるため。
export function actionOf(event: Pressed, selected: string, multiline: boolean): Action | undefined {
  if (event.isComposing || event.keyCode === 229) return undefined;
  if (event.key === "Escape") return { name: "close" };
  if (event.ctrlKey || event.altKey || event.shiftKey) return undefined;
  if (event.key === "Enter") return { name: "send", row: event.metaKey ? NEW_ROW : selected };
  if (event.metaKey || multiline) return undefined;
  if (event.key === "ArrowDown") return { name: "move", step: 1 };
  if (event.key === "ArrowUp") return { name: "move", step: -1 };
  return undefined;
}

export function moved(rows: Row[], selected: string, step: 1 | -1): string {
  const from = rows.findIndex((row) => row.id === selected);
  return rows[Math.min(Math.max(from + step, 0), rows.length - 1)]!.id;
}
