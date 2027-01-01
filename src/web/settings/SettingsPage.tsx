import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MAX_BOTS_RANGE, type Applies, type BotPermission, type SettingRow, type SettingsView } from "../../shared/settings.ts";
import { PageState } from "../bots/PageState.tsx";
import { chip } from "../bots/BotOverview.tsx";
import { api } from "../lib/api.ts";
import { reasonText } from "../lib/format.ts";
import { Link, paths } from "../lib/router.tsx";
import { useResource } from "../lib/useResource.ts";
import { BotModels } from "./BotModels.tsx";

const APPLIES: Record<Applies, string> = {
  next: "次に使うときから反映されます",
  restart: "サーバーの再起動で反映されます",
  install: "常駐サービスの再登録で反映されます",
};

const LABELS: Record<string, string> = {
  "github.owner": "GitHub のアカウント",
  "github.commitEmail": "コミットの名義",
  "github.trusted": "文を読ませてよい人",
  "github.ownRepos": "CoS のリポジトリ",
  "github.privatePatterns": "公開しない文字列",
  projectsDir: "リポジトリの保存先",
  cam: "アカウントの切り替え（cam）",
  "tracker.script": "担当の台帳",
  "tracker.aliases": "台帳の古い名前",
  "tracker.reads": "台帳を読むコマンド",
  bashGuard: "Bash で使う hook",
  "service.label": "常駐サービス名",
  "service.notify": "停止時の通知",
};

function accessLabel({ access, fenced, entrance }: BotPermission): string {
  if (entrance) return "窓口（固定）";
  if (!fenced) return "追加の絞り込みなし";
  return { none: "Read だけ", read: "読むだけ", write: "書き込みあり", manage: "開発の管理", implement: "実装", verify: "検証" }[access];
}

function MaxBots({ view, onSaved }: { view: SettingsView; onSaved: () => void }) {
  const { file, running, envOverride } = view.maxBots;
  const saved = file === null ? "" : String(file);
  const [text, setText] = useState<string>();
  const [outcome, setOutcome] = useState<{ error?: string }>();
  const value = text ?? saved;

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setOutcome(undefined);
    try {
      const { maxBots } = await api.saveSettings({ maxBots: value.trim() === "" ? null : Number(value) });
      // 読み直しが届くまで、保存前の値に戻さない。
      setText(maxBots.file === null ? "" : String(maxBots.file));
      setOutcome({});
      onSaved();
    } catch (error) {
      setOutcome({ error: reasonText(error) });
    }
  };

  return (
    <form className="flex flex-col gap-2 border-t py-5" data-setting="maxBots" data-file={file ?? ""} data-running={running ?? ""} data-pending={String(file !== running)} noValidate onSubmit={save}>
      <label htmlFor="max-bots" className="text-base font-semibold">
        同時に動く bot の数
      </label>
      <div className="flex items-center gap-2">
        <Input
          id="max-bots"
          type="number"
          inputMode="numeric"
          min={MAX_BOTS_RANGE.min}
          max={MAX_BOTS_RANGE.max}
          placeholder="上限なし"
          className="w-32"
          value={value}
          onChange={(event) => {
            setText(event.target.value);
            setOutcome(undefined);
          }}
        />
        <Button type="submit" data-testid="save-settings" disabled={value === saved}>
          保存
        </Button>
      </div>
      <p className="text-muted-foreground text-xs">
        {MAX_BOTS_RANGE.min}〜{MAX_BOTS_RANGE.max}。空欄は上限なしです。{APPLIES.restart}。いま反映されている値は{running ?? "上限なし"}です。
      </p>
      {envOverride && (
        <p className="text-muted-foreground text-xs" data-part="env-override">
          環境変数 COS_MAX_BOTS があるので、そちらが優先されます。
        </p>
      )}
      {outcome?.error && (
        <p role="alert" data-part="settings-error" className="text-destructive text-sm font-medium">
          {outcome.error}
        </p>
      )}
      {outcome && !outcome.error && (
        <p role="status" data-part="settings-saved" className="text-sm">
          保存しました
        </p>
      )}
    </form>
  );
}

function Values({ values }: { values: string[] }) {
  if (values.length === 0) return <span className="text-muted-foreground text-sm">未設定</span>;
  return (
    <ul className="flex flex-wrap gap-1.5">
      {values.map((value, index) => (
        <li key={index} className={`${chip} text-xs break-all`}>
          {value}
        </li>
      ))}
    </ul>
  );
}

function Row({ row }: { row: SettingRow }) {
  return (
    <li className="flex flex-col gap-1 py-3" data-setting={row.key}>
      <p className="text-sm font-medium">
        {LABELS[row.key] ?? row.key} <span className="text-muted-foreground text-xs font-normal">{row.key}</span>
      </p>
      <Values values={row.value} />
      <p className="text-muted-foreground text-xs">
        {row.applies.map((applies) => APPLIES[applies]).join("。")}
        {row.envOverride && `。環境変数 ${row.envOverride} が優先されます`}
      </p>
    </li>
  );
}

function Bot({ bot }: { bot: BotPermission }) {
  return (
    <li className="flex flex-col gap-1.5 py-3" data-permission={bot.name} data-access={bot.access} data-fenced={String(bot.fenced)}>
      <p className="text-sm font-medium">
        <Link href={paths.bot(bot.name)} className="underline-offset-4 hover:underline">
          {bot.name}
        </Link>
        <span className="text-muted-foreground ms-2 text-xs font-normal">
          {accessLabel(bot)}
          {bot.configured === "fenced" && !bot.entrance && "（access: fenced）"}
        </span>
      </p>
      {bot.scripts.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs" data-part="scripts">
          scripts
          <Values values={bot.scripts} />
        </div>
      )}
      {bot.notes && (
        <p className="text-foreground/80 text-sm whitespace-pre-wrap" data-part="notes">
          {bot.notes}
        </p>
      )}
    </li>
  );
}

export function SettingsPage() {
  const settings = useResource(api.settings, 15_000);
  const view = settings.data;
  return (
    <div className="flex flex-col gap-6" data-page="settings">
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold">設定</h1>
        <p className="text-muted-foreground text-sm">ここで変えられるのは、権限を広げない項目だけです。ほかは設定ファイルに書きます。</p>
      </header>
      {!view ? (
        <PageState resource={settings} what="設定" />
      ) : (
        <>
          {settings.error && <PageState resource={settings} what="設定" />}
          <MaxBots view={view} onSaved={settings.refresh} />
          <BotModels />
          <section className="flex flex-col gap-2">
            <h2 className="text-base font-semibold">bot の権限（見るだけ）</h2>
            <p className="text-muted-foreground text-xs">{APPLIES.next}。</p>
            <p className="text-muted-foreground text-xs" data-part="shared-stops">
              権限の設定の書き換え、公開や削除などの許可、検証前のマージ、public への push、更新の保存先、ほかの人の issue と PR への API の書き込みの止めは、どの bot にも掛かります。
            </p>
            <ul className="divide-y border-t">
              {view.bots.map((bot) => (
                <Bot key={bot.name} bot={bot} />
              ))}
            </ul>
          </section>
          <section className="flex flex-col gap-2">
            <h2 className="text-base font-semibold">ほかの項目（見るだけ）</h2>
            <ul className="divide-y border-t">
              {view.rows.map((row) => (
                <Row key={row.key} row={row} />
              ))}
            </ul>
          </section>
        </>
      )}
    </div>
  );
}
