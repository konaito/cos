import { ChoiceSelects } from "../chat/ChoiceSelects.tsx";
import { PageState } from "../bots/PageState.tsx";
import { api } from "../lib/api.ts";
import { Link, paths } from "../lib/router.tsx";
import { useResource } from "../lib/useResource.ts";
import { useSaving } from "../lib/useSaving.ts";

export function BotModels() {
  const loaded = useResource(api.botModels, 60_000);
  const { data, failure, save } = useSaving(loaded);
  return (
    <section className="flex flex-col gap-2" data-part="bot-models">
      <h2 className="text-base font-semibold">bot のプロバイダーとモデル</h2>
      <p className="text-muted-foreground text-xs">次に bot を立てたときから反映されます。選んだ値は、定義の model と環境変数 COS_BOT_MODEL より優先されます。CoS の分は、会話の入力欄の下で選びます。</p>
      {data?.providers
        .filter(({ available }) => !available)
        .map(({ id, label, reason }) => (
          <p key={id} className="text-muted-foreground text-xs" data-unavailable-provider={id}>
            {label}は選べません。{reason}。
          </p>
        ))}
      {failure && (
        <p role="alert" data-part="bot-models-error" className="text-destructive text-sm font-medium">
          変えられませんでした。{failure}
        </p>
      )}
      {!data || loaded.error ? <PageState resource={loaded} what="bot のモデル" /> : null}
      {data && (
        <ul className="divide-y border-t">
          {data.bots.map(({ name, fallback, choice, effortNote, refusals }) => (
            <li key={name} className="flex flex-col gap-1 py-2" data-bot-model={name}>
              <Link href={paths.bot(name)} className="text-sm font-medium underline-offset-4 hover:underline">
                {name}
              </Link>
              <div className="-ms-1.5 flex min-w-0 flex-wrap items-center gap-0.5">
                <ChoiceSelects
                  who={name}
                  providers={data.providers}
                  fallback={fallback}
                  choice={choice}
                  effortNote={effortNote}
                  refusals={refusals}
                  onChoose={(next) => void save({ ...data, bots: data.bots.map((bot) => (bot.name === name ? { ...bot, choice: next } : bot)) }, () => api.chooseBotModel(name, next))}
                />
              </div>
              {Object.entries(refusals ?? {}).map(([id, reason]) => (
                <p key={id} data-refused-provider={id} className="text-muted-foreground text-xs">
                  {data.providers.find((provider) => provider.id === id)?.label ?? id}は使えません。{reason}
                </p>
              ))}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
