import { api } from "../lib/api.ts";
import { useResource } from "../lib/useResource.ts";
import { useSaving } from "../lib/useSaving.ts";
import { ChoiceSelects } from "./ChoiceSelects.tsx";

// 別の画面で変えた分を拾う間隔。
const REFRESH_MS = 60_000;

// CoS のプロバイダー、モデル、effort。全部の会話で共通で、次の返事から使う。サーバーから取れないときは何も出さない。
export function ModelPicker() {
  const { data, failure, save } = useSaving(useResource(api.models, REFRESH_MS));
  if (!data) return null;
  return (
    <div className="flex max-w-full min-w-0 flex-wrap items-center gap-0.5" data-part="model-picker" title="CoSのプロバイダー、モデル、effort。全部の会話で共通で、次の返事から使います">
      <ChoiceSelects
        who="CoS"
        providers={data.providers}
        fallback={data.fallback}
        choice={data.choice}
        onChoose={(choice) => void save({ ...data, choice }, () => api.chooseModel(choice))}
      />
      {data.providers
        .filter(({ restricted }) => restricted)
        .map(({ id, label, reason }) => (
          <span key={id} data-restricted-provider={id} className="text-muted-foreground min-w-0 text-xs break-words">
            {label}は使えません。{reason}
          </span>
        ))}
      {failure && (
        <span role="alert" className="text-destructive min-w-0 text-xs font-medium break-words">
          変えられませんでした。{failure}
        </span>
      )}
    </div>
  );
}
