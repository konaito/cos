import type { ModelChoice, ModelFallback, ProviderInfo, ProviderTrouble } from "../../shared/protocol.ts";
import { formatDateTime } from "../lib/format.ts";

const SELECT =
  "text-muted-foreground hover:text-foreground [&>option]:bg-popover [&>option]:text-popover-foreground h-7 min-w-0 cursor-pointer appearance-none truncate rounded-md bg-transparent px-1.5 text-xs [field-sizing:content] hover:bg-accent";
const NOTE = "min-w-0 text-xs break-words";
const TROUBLE: Record<ProviderTrouble["kind"], string> = { missing: "コマンドが見つかりません", logged_out: "ログインが切れています", usage_limit: "利用上限に達しています" };

type Props = {
  // 読み上げる名前の頭。
  who: string;
  providers: ProviderInfo[];
  fallback: ModelFallback;
  choice: ModelChoice;
  effortNote?: string;
  refusals?: Record<string, string>;
  onChoose: (next: ModelChoice) => void;
};

// プロバイダー、モデル、effort の選択。選べない物は、選択肢に残して理由を出す。
export function ChoiceSelects({ who, providers, fallback: shared, choice, effortNote: definitionNote, refusals, onChoose }: Props) {
  const defaultId = providers[0]?.id;
  const selected = choice.provider ?? defaultId;
  const provider = providers.find(({ id }) => id === selected);
  const models = provider?.models ?? [];
  const other = selected === defaultId ? {} : { provider: selected };
  const fallback = provider?.fallback ?? shared;
  // 定義の effort は、既定のプロバイダーの物。
  const effortNote = selected === defaultId ? definitionNote : undefined;
  const blocked = (selected === undefined ? undefined : refusals?.[selected]) ?? (provider?.available ? undefined : (provider?.reason ?? ""));
  const effortsFor = (model: string | undefined) => (model ? models.find(({ value }) => value === model)?.efforts : fallback.efforts) ?? [];
  const efforts = effortNote ? [] : effortsFor(choice.model);
  return (
    <>
      <select
        className={SELECT}
        aria-label={`${who}のプロバイダー`}
        data-testid="provider-select"
        value={selected ?? ""}
        onChange={(event) => onChoose(event.target.value === defaultId ? {} : { provider: event.target.value })}
      >
        {!provider && <option value={selected}>{selected}</option>}
        {providers.map(({ id, label, available, restricted }) => (
          <option key={id} value={id} disabled={!available || refusals?.[id] !== undefined}>
            {label}
            {restricted || refusals?.[id] !== undefined ? "（この相手では使えません）" : available ? "" : "（まだ実行できません）"}
          </option>
        ))}
      </select>
      {blocked !== undefined || !provider ? (
        <span role="alert" data-part="provider-blocked" className={`${NOTE} text-destructive font-medium`}>
          この選択では動きません。{blocked}。{providers[0]?.label}を選び直してください
        </span>
      ) : (
        <>
          <select
            className={SELECT}
            aria-label={`${who}のモデル`}
            data-testid="model-select"
            value={choice.model ?? ""}
            onChange={(event) => {
              const model = event.target.value || undefined;
              onChoose({ ...other, model, effort: effortNote ? undefined : effortsFor(model).find((level) => level === choice.effort) });
            }}
          >
            <option value="">既定（{fallback.label}）</option>
            {models.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          {efforts.length > 0 ? (
            <select
              className={SELECT}
              aria-label={`${who}のeffort`}
              data-testid="effort-select"
              value={choice.effort ?? ""}
              onChange={(event) => onChoose({ ...other, model: choice.model, effort: efforts.find((level) => level === event.target.value) })}
            >
              <option value="">effort 既定{fallback.effort ? `（${fallback.effort}）` : ""}</option>
              {efforts.map((level) => (
                <option key={level} value={level}>
                  effort {level}
                </option>
              ))}
            </select>
          ) : (
            <span data-part="no-effort" className={`${NOTE} text-muted-foreground`}>
              {effortNote ?? "effort は選べません"}
            </span>
          )}
          {provider.trouble && (
            <span role="alert" data-part="provider-trouble" data-kind={provider.trouble.kind} className={`${NOTE} text-destructive font-medium`}>
              {TROUBLE[provider.trouble.kind]}。{provider.trouble.message}
              {provider.trouble.resetsAt !== undefined && `（${formatDateTime(provider.trouble.resetsAt * 1000)}に解除されます）`}
            </span>
          )}
          {provider.note && (
            <span data-part="provider-note" className={`${NOTE} text-muted-foreground`}>
              {provider.note}
            </span>
          )}
          {provider.reason && (
            <span data-part="provider-warning" className={`${NOTE} text-destructive`}>
              {provider.reason}
            </span>
          )}
        </>
      )}
    </>
  );
}
