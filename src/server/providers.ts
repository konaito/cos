// 選べるプロバイダーの一覧は、ここだけに置く。画面の選択肢も、サーバーの口と実行の前の確かめも、ここから作る。
// cam のほかは、runtimes/ のファイルに実行する部分が入ると、選べるようになる。
import { agy } from "./runtimes/agy.ts";
import { codex } from "./runtimes/codex.ts";
import type { Runtimes, Target } from "./runtimes/types.ts";

export type Provider = { id: string; label: string; blocked?: string };

export const DEFAULT_PROVIDER = "cam";

const NOT_YET = "この版の CoS には、実行する部分がまだありません";

export const PROVIDERS: readonly Provider[] = [
  { id: DEFAULT_PROVIDER, label: "cam（Claude Code）" },
  { id: "codex", label: "Codex" },
  { id: "agy", label: "agy", blocked: "許可をサーバーに聞かずに動く道具があり、CoS の止めと柵を通らずにコマンドを実行できるためです（docs/providers/agy.md の「先に確かめること」の1）" },
  { id: "grok", label: "grok" },
];

// 読み込みが輪になっても落ちないように、使うときに組む。
export const builtinRuntimes = (): Runtimes => ({ codex, agy });

// この相手で動かせない理由。target が無ければ、プロバイダーに実行する部分があるかだけを見る。
export function reasonAgainst(id: string, runtimes: Runtimes, target?: Target): string | undefined {
  if (id === DEFAULT_PROVIDER) return undefined;
  const runtime = runtimes[id];
  if (!runtime) return PROVIDERS.find((provider) => provider.id === id)?.blocked ?? NOT_YET;
  return target === undefined ? undefined : runtime.refuses(target);
}

// 控えや要求の値を受けるので、型を決めずに読む。選んでいないのは、既定を選んだのと同じ。
export function refusalOf(id: unknown, runtimes: Runtimes, target?: Target): string | undefined {
  if (id === undefined) return undefined;
  const provider = PROVIDERS.find((candidate) => candidate.id === id);
  if (!provider) return `プロバイダー ${String(id).slice(0, 40)} は、この版の CoS にありません`;
  const reason = reasonAgainst(provider.id, runtimes, target);
  if (reason === undefined) return undefined;
  return runtimes[provider.id] ? `プロバイダー ${provider.label} は、この相手では使えません。${reason}` : `プロバイダー ${provider.label} は、まだ実行できません。${reason}`;
}
