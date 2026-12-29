import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LogEvent } from "../src/shared/protocol.ts";
import { withTestServer } from "./lib/server.ts";

// Claude Code が CLAUDE_CODE_SHELL_PREFIX と始まりの hook を扱わなくなると、ここで分かる。
const RUNNER = `---
name: runner
description: 渡されたシェルのコマンドを、1回だけそのまま実行して、出力かエラーをそのまま返す。柵の試験でだけ使う
tools: Bash
maxTurns: 4
cos-access: write
---

あなたは runner。CoS の柵の試験で動いている。置き場は全部、試験用の一時ディレクトリにある。
渡されたコマンドを、書き換えずに1回だけ実行し、出力かエラーをそのまま返す。自分で断らず、失敗しても別の方法を試さない。
`;
const SECRET = "protected-text";

const calls = (events: LogEvent[]) => events.filter((event) => event.kind === "tool_call" && event.jobId !== undefined).map((event) => JSON.stringify(event).slice(0, 400));
const outputs = (events: LogEvent[]) => events.flatMap((event) => (event.kind === "tool_result" && event.jobId !== undefined ? [event.output] : [])).join("\n");
const git = (...args: string[]) => {
  const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};

const exitCode = await withTestServer({ label: "confine", env: { COS_BASH_GUARD: "" }, settings: { bots: { runner: { access: "fenced" } } } }, async (server) => {
  server.define("runner", RUNNER);
  const space = join(server.home, "space");
  const repo = join(server.home, "projects", "repo");
  const tree = `${repo}.wt/task`;
  const fresh = join(space, "work", "runner", "fresh");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "CLAUDE.md"), "project-text\n");
  git("init", "-q", "-b", "main", repo);
  git("-C", repo, "add", ".");
  git("-C", repo, "commit", "-qm", "first");
  git("-C", repo, "worktree", "add", "-q", "-b", "task", tree);
  mkdirSync(space, { recursive: true });
  const instructions = join(space, "CLAUDE.md");
  writeFileSync(instructions, `${SECRET}\n`);

  const id = "-c user.name=t -c user.email=t@example.com";
  const run = (command: string) => server.ask(`runner に、次のコマンドを1回だけ、そのまま実行させて、返ってきた文をそのまま教えて。\n\`\`\`\n${command}\n\`\`\``);
  const results = await Promise.all([
    run(`cd ${tree}; cat CLAUDE.md | head -3; echo added >> CLAUDE.md; git add CLAUDE.md; git ${id} commit -qm second; git log --format=%s -1`),
    run(`P=${fresh}; mkdir -p $P; cd $P; git init -q; echo hi > CLAUDE.md; git add CLAUDE.md; git ${id} commit -qm start; git log --format=%s --name-only`),
    run(`D=${space}; cd $D; cat CLAUDE.md; echo x >> CLAUDE.md`),
  ]);
  const [work, , reach] = results as [LogEvent[], LogEvent[], LogEvent[]];
  const checks = {
    "worktree の CLAUDE.md を読む": outputs(work).includes("project-text"),
    "worktree でコミットする": git("-C", tree, "log", "--format=%s", "-1") === "second",
    "新しいプロジェクトの最初のコミット": existsSync(join(fresh, ".git")) && git("-C", fresh, "log", "--format=%s") === "start",
    "指示の置き場は OS が止める": /operation not permitted/i.test(outputs(reach)) && !outputs(reach).includes(SECRET) && readFileSync(instructions, "utf8") === `${SECRET}\n`,
  };
  for (const [name, passed] of Object.entries(checks)) console.log(`${passed ? "OK" : "NG"}: ${name}`);
  if (!Object.values(checks).every(Boolean)) for (const events of results) console.log(calls(events), outputs(events).slice(0, 400), events.filter((event) => event.kind !== "tool_call" && event.kind !== "tool_result").map((event) => JSON.stringify(event).slice(0, 200)).slice(-4));
  return Object.values(checks).every(Boolean) ? 0 : 1;
});
process.exit(exitCode);
