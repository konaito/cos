// git と gh の本物を動かす直前に呼ばれる。終了コード0なら、呼んだ sh が本物を動かす。
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { outgoingOf } from "../outgoing.ts";
import { collectOutgoing, ghFacts, gitFacts, type Run } from "./facts.ts";

const [port = "", tool = "", real = "", ...args] = Bun.argv.slice(2);

const WAIT_MS = 100_000;

const here = process.env.COS_GUARD_CWD;
if (here) {
  process.chdir(here);
  process.env.PWD = here;
  delete process.env.COS_GUARD_CWD;
}

const runner = (command: string): Run => (more) => {
  const { exitCode, stdout, stderr } = Bun.spawnSync([command, ...more], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return { code: exitCode ?? 1, out: stdout.toString().replace(/\n$/, ""), err: stderr.toString() };
};

function stop(reason: string): never {
  console.error(`CoS の決まりで止めました: ${reason}`);
  process.exit(1);
}

let read: string | undefined;
const stdin = () => (read ??= readFileSync(0, "utf8"));

// gh の事実を集める git は、bot の PATH の先頭の確認役。読むだけなので、そのまま通る。
const git = runner(tool === "git" ? real : "git");
const collected =
  tool === "git"
    ? gitFacts(args, git, (name) => Bun.which(name) !== null)
    : ghFacts(args, { gh: runner(real), git, cwd: process.cwd(), env: process.env, home: homedir(), stdin });

if (collected === "pass") process.exit(0);
if ("failed" in collected) {
  process.stderr.write(collected.failed.message);
  process.exit(collected.failed.code);
}

type Answer = { allow?: boolean; deny?: string; outgoing?: boolean; parents?: Record<string, string> };

async function ask(facts: unknown): Promise<Answer> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/judge`, { method: "POST", body: JSON.stringify({ pid: process.pid, cwd: process.cwd(), facts }), signal: AbortSignal.timeout(WAIT_MS) });
    if (!response.ok) return { deny: `確認役が ${response.status} を返したので、実行していません` };
    return (await response.json()) as Answer;
  } catch (error) {
    return {
      deny: (error as Error).name === "TimeoutError" ? "確認役が時間内に答えないので、実行していません。少し待ってから、同じコマンドをもう一度実行してください" : "確認役が答えないので、書き込みは実行していません",
    };
  }
}

let answer = await ask(collected);
if (answer.outgoing && collected.tool === "git") {
  const outgoing = await collectOutgoing(args, collected.destinations, git, outgoingOf, answer.parents).catch((error) => stop(`push するコミットを読めないので、実行していません（${String(error).slice(0, 200)}）`));
  answer = await ask({ ...collected, outgoing });
}
if (answer.allow === true) process.exit(0);
stop(answer.deny ?? "確認役の答えを読めないので、実行していません");
