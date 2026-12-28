import { useState } from "react";
import type { ModelChoice, ModelSettings } from "../../shared/protocol.ts";
import { api } from "../lib/api.ts";
import { useResource } from "../lib/useResource.ts";

// 別の画面で変えた分を拾う間隔。
const REFRESH_MS = 60_000;
const SELECT =
  "text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 [&>option]:bg-popover [&>option]:text-popover-foreground h-7 min-w-0 cursor-pointer appearance-none truncate rounded-md bg-transparent px-1.5 text-xs outline-none [field-sizing:content] hover:bg-foreground/[0.04] focus-visible:ring-1";

// CoS のモデルと effort。全部の会話で共通で、次の返事から使う。一覧を取れないときは何も出さない。
export function ModelPicker() {
  const loaded = useResource(api.models, REFRESH_MS);
  const [saved, setSaved] = useState<{ from: ModelSettings | undefined; settings: ModelSettings }>();
  const [failed, setFailed] = useState(false);
  // 保存の返事は、次に読み直すまで使う。
  const settings = saved && saved.from === loaded.data ? saved.settings : loaded.data;
  if (!settings) return null;

  const { models, fallback, choice } = settings;
  const effortsFor = (model: string | undefined) => (model ? models.find(({ value }) => value === model)?.efforts : fallback.efforts) ?? [];
  const efforts = effortsFor(choice.model);

  const choose = async (next: ModelChoice) => {
    setFailed(false);
    setSaved({ from: loaded.data, settings: { ...settings, choice: next } });
    try {
      setSaved({ from: loaded.data, settings: await api.chooseModel(next) });
    } catch {
      setSaved(undefined);
      setFailed(true);
      loaded.refresh();
    }
  };

  return (
    <div className="flex max-w-full min-w-0 items-center gap-0.5" data-part="model-picker" title="CoSのモデルとeffort。全部の会話で共通で、次の返事から使います">
      <select
        className={SELECT}
        aria-label="CoSのモデル"
        data-testid="model-select"
        value={choice.model ?? ""}
        onChange={(event) => {
          const model = event.target.value || undefined;
          void choose({ model, effort: effortsFor(model).find((level) => level === choice.effort) });
        }}
      >
        <option value="">既定（{fallback.label}）</option>
        {models.map(({ value, label }) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
      {efforts.length > 0 && (
        <select
          className={SELECT}
          aria-label="CoSのeffort"
          data-testid="effort-select"
          value={choice.effort ?? ""}
          onChange={(event) => void choose({ model: choice.model, effort: efforts.find((level) => level === event.target.value) })}
        >
          <option value="">effort 既定{fallback.effort ? `（${fallback.effort}）` : ""}</option>
          {efforts.map((level) => (
            <option key={level} value={level}>
              effort {level}
            </option>
          ))}
        </select>
      )}
      {failed && (
        <span role="alert" className="text-destructive shrink-0 text-xs">
          変えられませんでした
        </span>
      )}
    </div>
  );
}
