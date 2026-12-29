import { chmodSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ConversationSessions } from "../../../../../src/shared/protocol.ts";
import { type Card, CARDS, COMPOSER_READY, DRAFT, FLOW, ROOT, type Root } from "../lib/page.ts";
import { CLAUDE_DIR } from "../lib/place.ts";
import { sleep } from "../lib/process.ts";
import { Run } from "../lib/run.ts";
import { api, readLog, restartServer } from "../lib/server.ts";

const RECORD_NOTICE = `document.querySelector('[data-part="session-notice"]')?.dataset.sessionState ?? null`;
const SEND_OFF = `document.querySelector('[data-testid="composer-send"]').disabled`;
const COPY = (target: string) => `[data-testid="copy-resume"][data-resume-target="${target}"]`;

export async function driveRecords(run: Run): Promise<void> {
  const { browser, state } = run;
  const linksOf = (id: string) => api<ConversationSessions>(state, `/api/conversations/${id}/sessions`);
  // 画面から写したコマンドの claude だけを偽物に替えて、シェルで動かす。
  const inTerminal = (command: string, prompt: string) => {
    const env = { ...process.env, CLAUDE_CONFIG_DIR: CLAUDE_DIR, LAUNCHER: state.launcher, PROMPT: prompt };
    const done = Bun.spawnSync(["/bin/sh", "-c", `claude() { "$LAUNCHER" "$@"; }\n${command} -p "$PROMPT"`], { env });
    if (done.exitCode !== 0) throw new Error(`端末の続きが失敗した: ${done.stderr.toString()}`);
  };
  const copied = async (target: string): Promise<string> => {
    await browser.until<boolean>("写すボタンが出る", `document.querySelector('${COPY(target)}') !== null`, (shown) => shown);
    browser.eval<null>(`(window.__copied = null, navigator.clipboard.writeText = (text) => { window.__copied = text; return Promise.resolve(); }, null)`);
    browser.click(COPY(target));
    await browser.until<string>("写したと出る", `document.querySelector('${COPY(target)}').dataset.copied`, (value) => value === "true");
    return browser.eval<string>("window.__copied");
  };

  browser.open("/");
  await browser.until<boolean>("入力欄が使える", COMPOSER_READY, (ready) => ready);
  run.same("新しい会話には、続けるコマンドが無い", browser.eval<number>(`document.querySelectorAll('[data-testid="copy-resume"]').length`), 0);
  await run.send("同時に2件");
  const id = await run.createdId();
  await run.settled();
  const links = await linksOf(id);
  const entrance = links.entrance.state === "present" ? links.entrance : undefined;
  const [jobId, job] = Object.entries(links.jobs)[0] ?? [];
  if (!entrance || !jobId || job?.state !== "present") throw new Error(`記録へのリンクが無い: ${JSON.stringify(links)}`);
  run.same("会話から、CoS のセッションを続けるコマンドを写せる", await copied("cos"), entrance.command);
  browser.screenshot("01-copied");
  run.openCards();
  run.same("委譲のカードから、bot のセッションを続けるコマンドを写せる", await copied(jobId), job.command);
  browser.eval<null>(`(document.querySelector('${COPY(jobId)}').scrollIntoView({ block: "center" }), null)`);
  await sleep(400);
  browser.screenshot("02-job-copied");

  inTerminal(entrance.command, "端末からの1通");
  inTerminal(job.command, "端末から bot への1通");
  await run.openConversation(id);
  const flow = await browser.until<string[]>("端末で続けた分が出る", FLOW, (value) => value.includes("端末からの1通"));
  run.same("端末で続けた分が、開くと最後に1回だけ出る", flow.slice(-2), ["端末からの1通", "CoS"]);
  const jobTexts = () => readLog(state, id).flatMap((event) => ("jobId" in event && event.jobId === jobId && (event.kind === "job_message" || event.kind === "text") ? [event.text] : []));
  run.same("bot の仕事で続けた分も、そのカードに入る", jobTexts().slice(-2), ["端末から bot への1通", "端末で答えた: 端末から bot への1通"]);
  browser.screenshot("03-from-terminal");
  await run.openConversation(id);
  await sleep(1000);
  run.same("開き直しても増えない", browser.eval<string[]>(FLOW), flow);

  const cards = browser.eval<Card[]>(CARDS).map(({ id: card, bot, status, steps }) => [card, bot, status, steps]);
  const copy = join(state.home, "conversations", `${id}.jsonl`);
  await restartServer(state, () => rmSync(copy));
  await run.openConversation(id);
  run.same("控えを消して立て直しても、同じ並びに戻る", browser.eval<string[]>(FLOW), flow);
  run.same("委譲のカードも、同じ状態と件数に戻る", browser.eval<Card[]>(CARDS).map(({ id: card, bot, status, steps }) => [card, bot, status, steps]), cards);
  run.check("控えのファイルも作り直される", existsSync(copy));
  browser.screenshot("04-rebuilt");
  await run.send("ありがとう");
  await run.settled();
  const sessions = readLog(state, id).flatMap((event) => (event.kind === "run_started" ? [event.sessionId] : []));
  run.same("立て直した後の1通も、同じセッションで続く", [...new Set(sessions)], [entrance.sessionId]);

  const folder = readdirSync(join(CLAUDE_DIR, "projects")).find((name) => existsSync(join(CLAUDE_DIR, "projects", name, `${entrance.sessionId}.jsonl`)));
  if (!folder) throw new Error("偽の claude の記録が無い");
  const file = join(CLAUDE_DIR, "projects", folder, `${entrance.sessionId}.jsonl`);
  chmodSync(file, 0);
  await run.openConversation(id);
  await browser.until<string | null>("読めないと出る", RECORD_NOTICE, (value) => value === "unreadable");
  browser.fill('[data-testid="composer-input"]', "書きかけの文");
  run.same("読めない間は送れず、これまでの画面は残る", [browser.eval<boolean>(SEND_OFF), browser.eval<string[]>(FLOW).length], [true, flow.length + 2]);
  browser.screenshot("05-unreadable");
  chmodSync(file, 0o600);
  browser.click('[data-testid="reload-session"]');
  await browser.until<string | null>("読み直すと消える", RECORD_NOTICE, (value) => value === null);
  run.same("読み直すと送れるようになり、書きかけも残る", [browser.eval<boolean>(SEND_OFF), browser.eval<string>(DRAFT)], [false, "書きかけの文"]);

  rmSync(file);
  const kept = readLog(state, id).length;
  await run.sendWithEnter("書きかけの文");
  await browser.until<string | null>("記録が無いと出る", RECORD_NOTICE, (value) => value === "missing");
  run.same("開いている間に記録が無くなっても、始めずに文を入力欄へ戻す", [await browser.until<string>("入力欄に戻る", DRAFT, (value) => value !== ""), browser.eval<boolean>(SEND_OFF), readLog(state, id).length], ["書きかけの文", true, kept]);
  run.same("sessionId が出て、続けるコマンドは消える", [browser.eval<string>(`document.querySelector('[data-part="session-notice"]').dataset.sessionId`), browser.eval<number>(`document.querySelectorAll('${COPY("cos")}').length`)], [entrance.sessionId, 0]);
  browser.screenshot("06-missing");
  browser.click('[data-testid="start-new"]');
  await browser.until<Root>("新しい会話へ移る", ROOT, (root) => root?.id === "" && root.loaded === "true");
  run.same("書きかけの文が、新しい会話へ移る", await browser.until<string>("書きかけ", DRAFT, (value) => value !== ""), "書きかけの文");
  browser.screenshot("07-start-new");
  browser.click('[data-testid="composer-send"]');
  const next = await run.createdId();
  await run.settled();
  run.check("新しい会話は、別のセッションで始まる", next !== id && readLog(state, next).some((event) => event.kind === "run_started" && event.sessionId !== entrance.sessionId));
  run.noErrors();
  run.offline();
}
