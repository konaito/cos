// bot の終わりは、CoS とマネージャーに文で届く。Claude Code の記録では、頼んだ人の文と同じ user の行になる。
export const NOTICE_HEAD = "【サーバーからの知らせ】";

export function noticedJobs(text: string, known: ReadonlySet<string>): string[] {
  return [...text.matchAll(/^## .* id=([\w-]+)$/gm)].map((match) => match[1]!).filter((id, index, all) => known.has(id) && all.indexOf(id) === index);
}
