import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BotModelSettings } from "../../../../../src/shared/protocol.ts";
import { SETTINGS_PATH, type SettingsView } from "../../../../../src/shared/settings.ts";
import { probe } from "../lib/browser.ts";
import { ROOT } from "../lib/page.ts";
import type { Run } from "../lib/run.ts";
import { sleep } from "../lib/process.ts";
import { api } from "../lib/server.ts";

const SECRET = "tok-marker-7f3a";
const SAMPLE = `{
  "github": { "owner": "your-login", "commitEmail": "12345678+your-login@users.noreply.github.com", "ownRepos": ["your-login/cos"], "privatePatterns": ["[\\\\w.+-]+@example\\\\.com"] },
  "projectsDir": "~/projects",
  "bots": {
    "note-writer": { "access": "read", "scripts": ["~/bin/report.sh"], "notes": "この bot に足したい事情を書く" }
  },
  "service": { "label": "local.example", "notify": ["~/bin/tell.sh", "${SECRET}"] }
}
`;

const PAGE = probe<boolean>(`document.querySelector('[data-page="settings"] [data-setting="maxBots"]') !== null`);
const MAX_BOTS = probe<{ file: string; pending: string; value: string }>(`(() => {
  const form = document.querySelector('[data-setting="maxBots"]');
  return { file: form.dataset.file, pending: form.dataset.pending, value: form.querySelector("input").value };
})()`);
const has = (selector: string) => probe<boolean>(`document.querySelector('${selector}') !== null`);

const BOT = '[data-bot-model="note-writer"]';
const BOT_ROW = probe<{ provider: string; disabled: string[]; model: string | null; blocked: boolean } | null>(`(() => {
  const row = document.querySelector('${BOT}');
  if (!row) return null;
  const provider = row.querySelector('[data-testid="provider-select"]');
  return { provider: provider.value, disabled: [...provider.options].filter((o) => o.disabled).map((o) => o.value), model: row.querySelector('[data-testid="model-select"]')?.value ?? null, blocked: row.querySelector('[data-part="provider-blocked"]') !== null };
})()`);

async function driveBotModels(run: Run): Promise<void> {
  const { browser, state } = run;
  const choice = async () => (await api<BotModelSettings>(state, "/api/models/bots")).bots.find((bot) => bot.name === "note-writer")!.choice;
  const control = join(state.home, "model-choice.json");
  const row = await browser.until("bot のモデルの行", BOT_ROW, (seen) => seen !== null);
  run.same("bot は、既定の cam で何も選んでいない。codex、agy、grok は選べない", row, { provider: "cam", disabled: ["codex", "agy", "grok"], model: "", blocked: false });
  run.same("選べない理由が3つ出る", browser.eval<string[]>(`[...document.querySelectorAll('[data-unavailable-provider]')].map((e) => e.dataset.unavailableProvider)`), ["codex", "agy", "grok"]);

  browser.select(`${BOT} [data-testid="model-select"]`, "opus");
  await browser.until("選んだモデル", BOT_ROW, (seen) => seen?.model === "opus");
  await sleep(600);
  run.same("選んだモデルがサーバーに残る", await choice(), { model: "opus" });
  browser.open("/settings");
  await browser.until("読み込み直しても同じ", BOT_ROW, (seen) => seen?.model === "opus");
  browser.eval(`(document.querySelector('[data-part="bot-models"]').scrollIntoView(), true)`);
  browser.screenshot("05-bot-models");

  try {
    writeFileSync(control, JSON.stringify({ bots: { "note-writer": { provider: "grok" } } }));
    browser.open("/settings");
    const blocked = await browser.until("選べないプロバイダーの控え", BOT_ROW, (seen) => seen?.blocked === true);
    run.same("控えのプロバイダーを、cam に見せ替えない", [blocked!.provider, blocked!.model], ["grok", null]);
    browser.eval(`(document.querySelector('${BOT}').scrollIntoView({ block: "center" }), true)`);
    browser.screenshot("06-bot-provider-blocked");
    browser.select(`${BOT} [data-testid="provider-select"]`, "cam");
    await browser.until("cam に戻す", BOT_ROW, (seen) => seen?.blocked === false && seen.model === "");
    await sleep(600);
    run.same("cam に戻せる", await choice(), {});
  } finally {
    rmSync(control, { force: true });
  }
}

export async function driveSettings(run: Run): Promise<void> {
  const { browser, state } = run;
  const file = join(state.home, "config.json");
  const backupDir = join(state.home, "config-backups");
  const backups = () => (existsSync(backupDir) ? readdirSync(backupDir) : []);
  const clear = () => {
    rmSync(file, { force: true });
    rmSync(backupDir, { recursive: true, force: true });
  };
  clear();
  writeFileSync(file, SAMPLE);
  try {
    await run.openConversation("c-seed-two-bots");
    run.same("会話の画面に、設定へのリンクが無い", browser.eval<number>(`document.querySelectorAll('a[href^="/settings"]').length`), 0);

    browser.navigate("/settings");
    await browser.until("設定の画面", PAGE, (shown) => shown);
    run.same("bot のモデルの欄の外にある入力欄は1つだけ", browser.eval<number>(`[...document.querySelectorAll('[data-page="settings"] :is(input, textarea, select)')].filter((field) => !field.closest('[data-part="bot-models"]')).length`), 1);
    run.check("知らせのコマンドの引数がページに無い", !browser.eval<boolean>(`document.documentElement.outerHTML.includes(${JSON.stringify(SECRET)})`));
    run.same(
      "前の版の狭める指定が残った bot は、追加の絞り込みなしと出る",
      browser.eval(`(() => { const row = document.querySelector('[data-permission="note-writer"]'); return [row.dataset.access, row.dataset.fenced]; })()`),
      ["write", "false"],
    );
    browser.screenshot("01-view");
    browser.eval(`(document.querySelector('[data-setting="github.owner"]').scrollIntoView(), true)`);
    browser.screenshot("01b-rows");

    await driveBotModels(run);

    browser.fill("#max-bots", "1");
    browser.click('[data-testid="save-settings"]');
    await browser.until("範囲の外の値の理由", has('[data-part="settings-error"]'), (shown) => shown);
    run.same("範囲の外の値では、ファイルが変わらない", [readFileSync(file, "utf8") === SAMPLE, backups().length], [true, 0]);
    browser.screenshot("02-invalid");

    browser.fill("#max-bots", "5");
    browser.click('[data-testid="save-settings"]');
    await browser.until("保存の表示", has('[data-part="settings-saved"]'), (shown) => shown);
    run.same("保存の表示が出た時点で、入力欄は保存した値のまま", browser.eval(MAX_BOTS).value, "5");
    run.same("該当のキーだけが変わる", JSON.parse(readFileSync(file, "utf8")), { ...JSON.parse(SAMPLE), maxBots: 5 });
    run.same("前の版が残る", backups().map((name) => readFileSync(join(backupDir, name), "utf8") === SAMPLE), [true]);
    await browser.until("保存した値と、再起動の前の違い", MAX_BOTS, (seen) => seen.file === "5" && seen.pending === "true" && seen.value === "5");
    browser.screenshot("03-saved");

    browser.open("/settings");
    await browser.until("読み込み直した後の画面", PAGE, (shown) => shown);
    run.same("読み込み直しても同じ値", browser.eval(MAX_BOTS).value, "5");

    const saved = readFileSync(file, "utf8");
    const forged = { origin: state.url, "sec-fetch-site": "same-origin", "content-type": "application/json" };
    const outside = await Promise.all([fetch(`${state.url}${SETTINGS_PATH}`, { headers: forged }), fetch(`${state.url}${SETTINGS_PATH}`, { method: "POST", headers: forged, body: '{"maxBots":7}' })]);
    const bodies = (await Promise.all(outside.map((response) => response.json()))) as Partial<SettingsView>[];
    run.same("ブラウザでないプロセスは、読むことも保存もできない", [outside.map((response) => response.status), bodies.some((body) => body.rows), readFileSync(file, "utf8") === saved], [[403, 403], false, true]);

    browser.viewport(390, 844);
    browser.dark(true);
    run.same("狭い画面で横にはみ出さない", browser.eval<number>("document.documentElement.scrollWidth - innerWidth"), 0);
    browser.screenshot("04-narrow-dark");
    browser.dark(false);
    browser.viewport(1440, 900);
    run.same("ページのエラーが無い", browser.errors().filter((line) => !line.includes("400")), []);
    browser.open("/");
    await browser.until("会話の画面に戻る", ROOT, (root) => root?.loaded === "true");
  } finally {
    clear();
  }
}
