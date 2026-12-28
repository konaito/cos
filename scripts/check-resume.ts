import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LogEvent, SessionLink } from "../src/shared/protocol.ts";
import { chooseProfile } from "../src/server/profile.ts";
import { loadConfig } from "../src/server/config.ts";
import { scrubEnv } from "../src/server/env.ts";
import { findSession } from "../src/server/transcript.ts";
import { claudesOf, claudesUnder, withTestServer } from "./lib/server.ts";

// 1通送る → 止める → 控えを消す → 立て直す → 端末で続ける → 記録を隠す、を本物の Claude Code で通す。
const keeper = `---
name: word-keeper
description: 合言葉を預かる試験用の bot。合言葉を預けるときに使う
tools: Read
maxTurns: 3
---

渡された合言葉を覚え、「預かった」とだけ返す。後で聞かれたら、その合言葉だけを返す。
`;

const checks: [string, boolean][] = [];
const check = (name: string, ok: boolean) => {
  checks.push([name, ok]);
  console.log(`${ok ? "OK" : "NG"}: ${name}`);
};
const texts = (events: LogEvent[], jobId?: string) => events.flatMap((event) => (event.kind === "text" && event.jobId === jobId ? [event.text] : [])).join("\n");
const shape = (events: LogEvent[]) =>
  events
    .filter((event) => event.kind !== "user_queued")
    .map(({ seq: _seq, at: _at, ...body }) => JSON.stringify(body, (key, value: unknown) => (key === "messageId" || key === "durationMs" ? undefined : value)))
    .sort();

await withTestServer("resume", async (server) => {
  writeFileSync(join(server.agentsDir, "word-keeper.md"), keeper);
  const choice = await chooseProfile(loadConfig());
  if (!choice.ok) throw new Error(choice.limit.message);
  // 画面から写したコマンドを、そのままシェルに渡す。
  const inTerminal = async (link: SessionLink | undefined, prompt: string) => {
    if (link?.state !== "present") throw new Error(`続けるコマンドが無い: ${JSON.stringify(link)}`);
    const script = `claude() { "$LAUNCHER" "$@"; }\n${link.command} -p "$PROMPT" --model haiku`;
    const proc = Bun.spawn(["/bin/sh", "-c", script], { env: { ...scrubEnv(process.env), LAUNCHER: choice.launcher ?? "claude", PROMPT: prompt }, stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: 60_000 });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) throw new Error(`端末の claude が ${code} で終わった: ${err}${out}`);
    return out.trim();
  };
  const opened = async (id: string, done: (events: LogEvent[]) => boolean) => {
    const page = new AbortController();
    void fetch(`${server.base}/api/conversations/${id}/events`, { signal: page.signal }).catch(() => undefined);
    for (let i = 0; i < 50 && !done(await server.log(id)); i++) await Bun.sleep(100);
    page.abort();
    return server.log(id);
  };

  const { id } = await server.newConversation();
  let most = 0;
  let watching = true;
  const watch = (async () => {
    while (watching) {
      most = Math.max(most, await claudesUnder(server.pid));
      await Bun.sleep(300);
    }
  })();
  await server.send(id, "覚えておいて。私の好きな花は「すみれ」。あわせて、word-keeper に合言葉「ひばり」を預けて。");
  watching = false;
  await watch;
  const idle = [await claudesUnder(server.pid), await claudesOf(server.home)];
  check(`動いている間は claude がいて（最大${most}）、終わると0になる（サーバーの下${idle[0]}、全体${idle[1]}）`, most > 0 && idle.every((count) => count === 0));

  const before = await server.log(id);
  const job = before.find((event) => event.kind === "job_started");
  if (job?.kind !== "job_started") throw new Error("bot が立たなかった");
  await server.restart(() => rmSync(join(server.home, "conversations", `${id}.jsonl`)));
  const rebuilt = await server.log(id);
  const [old, fresh] = [shape(before), shape(rebuilt)];
  const differs = [...old.filter((line) => !fresh.includes(line)).map((line) => `- ${line}`), ...fresh.filter((line) => !old.includes(line)).map((line) => `+ ${line}`)];
  for (const line of differs) console.log(`  ${line.slice(0, 400)}`);
  check(`控えを消して立て直すと、同じ画面に戻る（${before.length}件と${rebuilt.length}件）`, differs.length === 0);

  const answered = await server.send(id, "私の好きな花は？ その名前だけを答えて。");
  check("立て直した後も、前の文脈から続く", texts(answered).includes("すみれ"));

  const links = await server.sessions(id);
  const said = await inTerminal(links.entrance, "好きな花をもう1つ足す。「りんどう」。2つとも並べて答えて");
  const shown = await opened(id, (events) => texts(events).includes("りんどう"));
  check("端末で続けた分が、会話を開くと出る", said.includes("りんどう") && texts(shown).includes("りんどう") && shown.some((event) => event.kind === "user" && event.text.includes("りんどう")));
  const kept = await inTerminal(links.jobs[job.jobId], "預けた合言葉は？");
  const inJob = await opened(id, (events) => events.some((event) => event.kind === "job_message"));
  check("bot の仕事も端末で続けられ、委譲のカードに出る", kept.includes("ひばり") && texts(inJob, job.jobId).includes("ひばり"));
  const again = await opened(id, () => false);
  check("開き直しても、同じ分を二重に足さない", again.length === inJob.length);
  check("端末の分も含めて、CoS が続きを答える", texts(await server.send(id, "私の好きな花を全部、名前だけで答えて。")).includes("りんどう"));

  const { entrance } = await server.sessions(id);
  const found = entrance.state === "present" ? findSession(entrance.sessionId) : undefined;
  if (found?.state !== "present") throw new Error("記録が見つからない");
  const length = (await server.log(id)).length;
  // 隠すのは、この試験が作った記録だけ。
  renameSync(found.path, `${found.path}.hidden`);
  const refused = await server.post(id, "続けて");
  const missing = (await server.sessions(id)).entrance.state;
  renameSync(`${found.path}.hidden`, found.path);
  check(`記録が無いと断り（${refused}、${missing}）、新しいセッションにしない`, refused === 409 && missing === "missing" && (await server.log(id)).length === length);
  check("記録が戻ると、また続けられる", texts(await server.send(id, "私が最初に言った花は？ 名前だけ。")).includes("すみれ"));
  check("最後に claude が残っていない", (await claudesUnder(server.pid)) === 0 && (await claudesOf(server.home)) === 0);
});
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
