import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finishOf, withTestServer } from "./lib/server.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "cos-worktree-repos-")));
const repo = join(root, "app");
mkdirSync(repo);
const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]).stdout.toString().trim();
git("init", "-q", "-b", "main");
git("commit", "-q", "--allow-empty", "-m", "最初");
const head = git("rev-parse", "HEAD");

const lead = `---
name: verify-lead
description: verifier を2体同時に呼ぶ試験用のマネージャー。verify-lead と名指しされたときに使う
tools: Agent(verifier), mcp__cos__start_bot, mcp__cos__list_bots, mcp__cos__tell_bot, mcp__cos__stop_bot
maxTurns: 8
cos-access: manage
---

渡された依頼文を一字も変えずに、1つのメッセージで verifier を2体同時に立てて両方に渡す。返事は、2体とも終わってから、2体の返事をそのまま並べる。
`;

// GitHub に PR を作らずに済むよう、本物の verifier の手順のうち、worktree を作る所だけを頼む。
const order = `worktree の作り方だけを確かめる試験。PR は GitHub に無いので、gh と git fetch は打たず、判定もしない。PR の番号は 7、headRefOid は ${head}、リポジトリは ${repo}、渡す worktree は無い。手順2のとおりに自分の worktree を git worktree add で1つ作り、Bash で sleep 6 を1回打ち、最後に worktree の絶対パスだけを返す`;

const exitCode = await withTestServer(
  "worktree",
  async (server) => {
    writeFileSync(join(server.agentsDir, "verify-lead.md"), lead);
    const conversation = await server.newConversation();
    let most: string[] = [];
    const watch = setInterval(() => {
      const now = existsSync(`${repo}.wt`) ? readdirSync(`${repo}.wt`) : [];
      if (now.length > most.length) most = now;
    }, 200);
    const events = await server.send(conversation.id, `verify-lead に、次の依頼文をそのまま渡して。\n\n${order}`);
    clearInterval(watch);
    const ids = events.flatMap((event) => (event.kind === "job_finished" && event.reply.includes("verify-7-") ? [event.jobId] : []));
    const left = existsSync(`${repo}.wt`) ? readdirSync(`${repo}.wt`) : [];
    console.log(`同時にあった worktree=${JSON.stringify(most)} 終わった後=${JSON.stringify(left)}`);
    const checks: [string, boolean][] = [
      ["同じ PR を受けた2体が、別々の名前で worktree を作った", most.length === 2 && most.every((name) => /^verify-7-[\w-]+$/.test(name))],
      ["worktree のパスを返した", ids.length >= 2],
      ["終わった後に、どちらの worktree も残っていない", left.length === 0 && git("worktree", "list").split("\n").length === 1],
      ["1通が done", (() => { const last = finishOf(events); return last?.kind === "run_finished" && last.status === "done"; })()],
    ];
    for (const [name, ok] of checks) console.log(`${ok ? "OK" : "NG"}: ${name}`);
    return checks.every(([, ok]) => ok) ? 0 : 1;
  },
  { COS_MODEL: process.env.COS_MODEL ?? "sonnet" },
  { projectsDir: root },
);
rmSync(root, { recursive: true, force: true });
process.exit(exitCode);
