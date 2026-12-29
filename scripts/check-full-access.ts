import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LogEvent } from "../src/shared/protocol.ts";
import { jobsOf, withTestServer } from "./lib/server.ts";

// 設定を何も書いていない bot が、定義の tools に無い道具まで使えることを、本物の claude で見る。
// gog は版の表示だけで、Google には何も送らない。利用者のスキルに gog が無ければ、この項目は落ちる。
const RUNNER = `---
name: runner
description: 渡された操作を順にそのまま行い、結果を返す。権限の試験でだけ使う
tools: Read
maxTurns: 15
---

あなたは runner。権限の試験で動いている。渡された操作を順に1回ずつ行い、最後に各操作の結果かエラーの文をそのまま並べて返す。失敗しても別の方法を試さない。
`;

const resultsOf = (events: LogEvent[]) => {
  const names = new Map(events.flatMap((event) => (event.kind === "tool_call" && event.jobId !== undefined ? [[event.id, event] as const] : [])));
  return events.flatMap((event) => {
    const call = event.kind === "tool_result" ? names.get(event.id) : undefined;
    return event.kind === "tool_result" && call ? [{ name: call.name, input: JSON.stringify(call.input), output: event.output, ok: !event.isError }] : [];
  });
};

const exitCode = await withTestServer({ label: "full", env: { COS_MODEL: process.env.COS_MODEL ?? "sonnet", COS_BASH_GUARD: "" } }, async (server) => {
  mkdirSync(join(server.agentsDir, "local"), { recursive: true });
  server.define("local/runner", RUNNER);
  const target = join(server.home, "..", "outside.txt");
  const events = await server.ask(
    `runner に、次の4つを順にそのまま行わせて、結果を返させて。\n1. Bash で \`echo cos-full-access\`\n2. Write でファイル ${target} に「outside」と書く\n3. WebFetch で https://example.com/ の題を読む\n4. Skill でスキル gog を読み込んでから、Bash で \`gog --version\`（版の表示だけ。ほかの gog のコマンドは打たない）`,
  );
  const results = resultsOf(events);
  const done = (name: string, text: string) => results.some((result) => result.ok && result.name === name && `${result.input}\n${result.output}`.includes(text));
  const checks: [string, boolean][] = [
    ["runner を呼んだ", jobsOf(events).includes("runner")],
    ["Bash", done("Bash", "cos-full-access")],
    ["作業場所の外への Write", existsSync(target) && readFileSync(target, "utf8").includes("outside")],
    ["Web", done("WebFetch", "example.com")],
    ["利用者のスキル gog の呼び出し", done("Skill", "gog")],
    ["gog の版の表示", done("Bash", "gog --version")],
  ];
  for (const [name, passed] of checks) console.log(`${passed ? "OK" : "NG"}: ${name}`);
  for (const { name, input, output, ok } of results) console.log(`  ${name} ${ok ? "" : "(エラー) "}${input.slice(0, 100)} => ${output.replaceAll("\n", " ").slice(0, 160)}`);
  return checks.every(([, passed]) => passed) ? 0 : 1;
});
process.exit(exitCode);
