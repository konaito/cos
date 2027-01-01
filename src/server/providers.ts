// 選べるプロバイダーの一覧は、ここだけに置く。画面の選択肢も、サーバーの口と実行の前の確かめも、ここから作る。
// unavailable があるものは、理由を見せて選ばせない。
export type Provider = { id: string; label: string; unavailable?: string };

export const DEFAULT_PROVIDER = "cam";

const NOT_YET = "この版の CoS には、実行する部分がまだありません";

export const PROVIDERS: readonly Provider[] = [
  { id: DEFAULT_PROVIDER, label: "cam（Claude Code）" },
  { id: "codex", label: "Codex", unavailable: NOT_YET },
  { id: "agy", label: "agy", unavailable: NOT_YET },
  { id: "grok", label: "grok", unavailable: NOT_YET },
];

// 控えや要求の値を受けるので、型を決めずに読む。選んでいないのは、既定を選んだのと同じ。
export function refusalOf(id: unknown): string | undefined {
  if (id === undefined) return undefined;
  const provider = PROVIDERS.find((candidate) => candidate.id === id);
  if (!provider) return `プロバイダー ${String(id).slice(0, 40)} は、この版の CoS にありません`;
  return provider.unavailable === undefined ? undefined : `プロバイダー ${provider.label} は、まだ実行できません。${provider.unavailable}`;
}
