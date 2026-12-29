import { chmodSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ConversationSessions } from "../../../../../src/shared/protocol.ts";
import { CARDS, DRAFT, FLOW, INPUT, ROOT } from "../lib/page.ts";
import { CLAUDE_DIR, type State } from "../lib/place.ts";
import { sleep } from "../lib/process.ts";
import { Run } from "../lib/run.ts";
import { api, readLog, restartServer } from "../lib/server.ts";
import { probe } from "../lib/browser.ts";

const RECORD_NOTICE = probe<string | null>(`document.querySelector('[data-part="session-notice"]')?.dataset.sessionState ?? null`);
const SEND_OFF = probe<boolean>(`document.querySelector('[data-testid="composer-send"]').disabled`);
const COPY = (target: string) => `[data-testid="copy-resume"][data-resume-target="${target}"]`;

// 画面から写したコマンドの claude だけを偽物に替えて、シェルで動かす。
function inTerminal(state: State, command: string, prompt: string): void {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: CLAUDE_DIR, LAUNCHER: state.launcher, PROMPT: prompt };
  const done = Bun.spawnSync(["/bin/sh", "-c", `claude() { "$LAUNCHER" "$@"; }\n${command} -p "$PROMPT"`], { env });
  if (done.exitCode !== 0) throw new Error(`ターミナルの続きが失敗した: ${done.stderr.toString()}`);
}

async function copied({ browser }: Run, target: string): Promise<string> {
  await browser.untilTrue("写すボタンが出る", `document.querySelector('${COPY(target)}') !== null`);
  browser.eval<null>(`(window.__copied = null, navigator.clipboard.writeText = (text) => { window.__copied = text; return Promise.resolve(); }, null)`);
  browser.click(COPY(target));
  await browser.until<string>("写したと出る", `document.querySelector('${COPY(target)}').dataset.copied`, (value) => value === "true");
  return browser.eval<string>("window.__copied");
}

type Copied = { id: string; jobId: string; sessionId: string; commands: { entrance: string; job: string } };

async function copyCommands(run: Run): Promise<Copied> {
  const { browser, state } = run;
  await run.openHome();
  run.same("新しい会話には、続けるコマンドが無い", browser.eval<number>(`document.querySelectorAll('[data-testid="copy-resume"]').length`), 0);
  await run.send("同時に2件");
  const id = await run.createdId();
  await run.settled();
  const links = await api<ConversationSessions>(state, `/api/conversations/${id}/sessions`);
  const entrance = links.entrance.state === "present" ? links.entrance : undefined;
  const [jobId, job] = Object.entries(links.jobs)[0] ?? [];
  if (!entrance || !jobId || job?.state !== "present") throw new Error(`記録へのリンクが無い: ${JSON.stringify(links)}`);
  run.same("会話から、CoS のセッションを続けるコマンドを写せる", await copied(run, "cos"), entrance.command);
  browser.screenshot("01-copied");
  run.openCards();
  run.same("委譲のカードから、bot のセッションを続けるコマンドを写せる", await copied(run, jobId), job.command);
  browser.eval<null>(`(document.querySelector('${COPY(jobId)}').scrollIntoView({ block: "center" }), null)`);
  await sleep(400);
  browser.screenshot("02-job-copied");
  return { id, jobId, sessionId: entrance.sessionId, commands: { entrance: entrance.command, job: job.command } };
}

async function continueInTerminal(run: Run, { id, jobId, commands }: Copied): Promise<string[]> {
  const { browser, state } = run;
  inTerminal(state, commands.entrance, "ターミナルからの1通");
  inTerminal(state, commands.job, "ターミナルから bot への1通");
  await run.openConversation(id);
  const flow = await browser.until("ターミナルで続けた分が出る", FLOW, (value) => value.includes("ターミナルからの1通"));
  run.same("ターミナルで続けた分が、開くと最後に1回だけ出る", flow.slice(-2), ["ターミナルからの1通", "CoS"]);
  run.same("返事の下には、保存した値ではなく「ターミナル」と出る", browser.eval<string>(`[...document.querySelectorAll('[data-part="run-meta"]')].at(-1)?.textContent.split(" · ").at(-1) ?? ""`), "ターミナル");
  const jobTexts = () => readLog(state, id).flatMap((event) => ("jobId" in event && event.jobId === jobId && (event.kind === "job_message" || event.kind === "text") ? [event.text] : []));
  run.same("bot の仕事で続けた分も、そのカードに入る", jobTexts().slice(-2), ["ターミナルから bot への1通", "ターミナルで答えた: ターミナルから bot への1通"]);
  browser.screenshot("03-from-terminal");
  await run.openConversation(id);
  await sleep(1000);
  run.same("開き直しても増えない", browser.eval(FLOW), flow);
  return flow;
}

async function rebuildCopy(run: Run, { id, sessionId }: Copied, flow: string[]): Promise<void> {
  const { browser, state } = run;
  const cards = browser.eval(CARDS).map(({ id: card, bot, status, steps }) => [card, bot, status, steps]);
  const copy = join(state.home, "conversations", `${id}.jsonl`);
  await restartServer(state, () => rmSync(copy));
  await run.openConversation(id);
  run.same("控えを消して立て直しても、同じ並びに戻る", browser.eval(FLOW), flow);
  run.same("委譲のカードも、同じ状態と件数に戻る", browser.eval(CARDS).map(({ id: card, bot, status, steps }) => [card, bot, status, steps]), cards);
  run.check("控えのファイルも作り直される", existsSync(copy));
  browser.screenshot("04-rebuilt");
  await run.send("ありがとう");
  await run.settled();
  const sessions = readLog(state, id).flatMap((event) => (event.kind === "run_started" ? [event.sessionId] : []));
  run.same("立て直した後の1通も、同じセッションで続く", [...new Set(sessions)], [sessionId]);
}

async function hideRecord(run: Run, { id, sessionId }: Copied, flow: string[]): Promise<string> {
  const { browser } = run;
  const folder = readdirSync(join(CLAUDE_DIR, "projects")).find((name) => existsSync(join(CLAUDE_DIR, "projects", name, `${sessionId}.jsonl`)));
  if (!folder) throw new Error("偽の claude の記録が無い");
  const file = join(CLAUDE_DIR, "projects", folder, `${sessionId}.jsonl`);
  chmodSync(file, 0);
  await run.openConversation(id);
  await browser.until("読めないと出る", RECORD_NOTICE, (value) => value === "unreadable");
  browser.fill(INPUT, "書きかけの文");
  run.same("読めない間は送れず、これまでの画面は残る", [browser.eval(SEND_OFF), browser.eval(FLOW).length], [true, flow.length + 2]);
  browser.screenshot("05-unreadable");
  chmodSync(file, 0o600);
  browser.click('[data-testid="reload-session"]');
  await browser.until("読み直すと消える", RECORD_NOTICE, (value) => value === null);
  run.same("読み直すと送れるようになり、書きかけも残る", [browser.eval(SEND_OFF), browser.eval(DRAFT)], [false, "書きかけの文"]);
  return file;
}

async function loseRecord(run: Run, { id, sessionId }: Copied, file: string): Promise<void> {
  const { browser, state } = run;
  rmSync(file);
  const kept = readLog(state, id).length;
  await run.sendWithEnter("書きかけの文");
  await browser.until("記録が無いと出る", RECORD_NOTICE, (value) => value === "missing");
  run.same("開いている間に記録が無くなっても、始めずに文を入力欄へ戻す", [await browser.until("入力欄に戻る", DRAFT, (value) => value !== ""), browser.eval(SEND_OFF), readLog(state, id).length], ["書きかけの文", true, kept]);
  run.same("sessionId が出て、続けるコマンドは消える", [browser.eval<string>(`document.querySelector('[data-part="session-notice"]').dataset.sessionId`), browser.eval<number>(`document.querySelectorAll('${COPY("cos")}').length`)], [sessionId, 0]);
  browser.screenshot("06-missing");
  browser.click('[data-testid="start-new"]');
  await browser.until("新しい会話へ移る", ROOT, (root) => root?.id === "" && root.loaded === "true");
  run.same("書きかけの文が、新しい会話へ移る", await browser.until("書きかけ", DRAFT, (value) => value !== ""), "書きかけの文");
  browser.screenshot("07-start-new");
  browser.click('[data-testid="composer-send"]');
  const next = await run.createdId();
  await run.settled();
  run.check("新しい会話は、別のセッションで始まる", next !== id && readLog(state, next).some((event) => event.kind === "run_started" && event.sessionId !== sessionId));
}

export async function driveRecords(run: Run): Promise<void> {
  const conversation = await copyCommands(run);
  const flow = await continueInTerminal(run, conversation);
  await rebuildCopy(run, conversation, flow);
  const file = await hideRecord(run, conversation, flow);
  await loseRecord(run, conversation, file);
  run.noErrors();
  run.offline();
}
