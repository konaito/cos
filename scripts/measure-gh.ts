// 確認待ちの読み直しと hook が、1時間に gh を何回打つかを、作り物の状態と偽の git と gh で数える。GitHub は呼ばない。
// 使い方: bun scripts/measure-gh.ts [測る checkout の根]
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const target = resolve(process.argv[2] ?? join(import.meta.dir, ".."));
const { Attention } = await import(join(target, "src/server/attention.ts"));
const { trustRuling } = await import(join(target, "src/server/trust.ts"));

const REPOS = 8;
// 本体に残った worktree。マージ済み（squash なので base より先のまま）、開いた PR、PR 無し、コミット無し。
const WORKTREES = { merged: 150, open: 10, unshipped: 20, empty: 20 };
const REPORTED = { MERGED: 100, OPEN: 10, CLOSED: 10 };
const BOTS = 3;
const COMMANDS_PER_BOT_PER_MINUTE = 2;
// hook の一覧の読み取りと bot の一覧は、100件ごとに1ポイント。ここでは300件とする。
const PAGES = 3;
const POLL_MS = 5000;
const HOUR = 3600_000;

type State = "OPEN" | "MERGED" | "CLOSED";
type Kind = keyof typeof WORKTREES;
type Listed = { number: number; repo: string; ref: string; sha: string; state: State; updated: number };

const sha = (n: number) => n.toString(16).padStart(40, "0");
const urlOf = (pull: Listed) => `https://github.com/${pull.repo}/pull/${pull.number}`;
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
const no = { code: 1, stdout: "", stderr: "" };

async function measure(bots: number) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cos-measure-")));
  const projects = join(root, "projects");
  const pulls: Listed[] = [];
  const trees = new Map<string, { repo: string; branch: string; sha: string; kind: Kind }>();
  const add = (repo: string, ref: string, head: string, state: State) => {
    const pull = { number: pulls.length + 1, repo, ref, sha: head, state, updated: pulls.length };
    pulls.push(pull);
    return pull;
  };

  const tracked: Record<string, unknown> = {};
  let n = 0;
  for (const [kind, count] of Object.entries(WORKTREES) as [Kind, number][]) {
    for (let i = 0; i < count; i++, n++) {
      const name = `repo${n % REPOS}`;
      const path = join(projects, `${name}.wt`, `w${n}`);
      mkdirSync(path, { recursive: true });
      mkdirSync(join(projects, name, ".git"), { recursive: true });
      trees.set(path, { repo: `alice/${name}`, branch: `b${n}`, sha: sha(n + 1), kind });
      tracked[path] = { conversationId: "c1", at: "2026-01-01T00:00:00.000Z", tips: {} };
      if (kind === "merged") add(`alice/${name}`, `b${n}`, sha(n + 1), "MERGED");
      if (kind === "open") add(`alice/${name}`, `b${n}`, sha(n + 1), "OPEN");
    }
  }
  const reported: Listed[] = [];
  for (const [state, count] of Object.entries(REPORTED) as [State, number][]) {
    for (let i = 0; i < count; i++) reported.push(add(`alice/repo${i % REPOS}`, `r${pulls.length}`, sha(10_000 + i), state));
  }
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "attention.json"), JSON.stringify({ acks: {}, prs: {}, worktrees: {}, tracked }));
  // bot の報告に URL がある PR は、確認待ちが状態を確かめる。
  const events = [{ seq: 1, at: "2026-01-01T00:00:00.000Z", kind: "job_finished", jobId: "j", botId: "implementer", status: "done", reply: reported.map(urlOf).join(" ") }];

  const gh = new Map<string, number>();
  const tally = (kind: string, times = 1) => gh.set(kind, (gh.get(kind) ?? 0) + times);

  const git = (dir: string, [verb, ...args]: string[]) => {
    const tree = trees.get(dir)!;
    const all = args.join(" ");
    if (verb === "config" || verb === "merge-base") return no;
    if (verb === "symbolic-ref") return ok("origin/main");
    if (verb === "remote") return ok(`https://github.com/${tree.repo}.git`);
    if (verb === "rev-list") return ok(tree.kind === "empty" ? "0" : "1");
    if (verb === "rev-parse" && all === "--abbrev-ref HEAD") return ok(tree.branch);
    if (verb === "rev-parse" && all.includes("--git-common-dir")) return ok(join(projects, tree.repo.split("/")[1]!, ".git"));
    if (verb === "rev-parse") return ok(tree.sha);
    return ok("");
  };

  const graphqlPull = (pull: Listed) => ({ url: urlOf(pull), state: pull.state, headRefOid: pull.sha });
  const restPull = (pull: Listed) => ({
    number: pull.number,
    html_url: urlOf(pull),
    state: pull.state === "OPEN" ? "open" : "closed",
    merged_at: pull.state === "MERGED" ? "2026-01-01T00:00:00Z" : null,
    updated_at: new Date(Date.UTC(2026, 0, 1) + pull.updated * 1000).toISOString(),
    head: { sha: pull.sha, ref: pull.ref },
  });
  const rest = (path: string, given: string | undefined) => {
    const asked = new URL(path, "https://api.github.com/");
    const [, , owner, name, , number] = asked.pathname.split("/");
    const repo = `${owner}/${name}`;
    const head = asked.searchParams.get("head")?.split(":");
    const own = pulls.filter((pull) => pull.repo === repo);
    const found = number
      ? restPull(own.find((pull) => pull.number === Number(number))!)
      : own.filter((pull) => !head || (head[0] === owner && pull.ref === head[1])).sort((a, b) => b.updated - a.updated).slice(0, 100).map(restPull);
    const body = JSON.stringify(found);
    const etag = `"${Bun.hash(body)}"`;
    const unchanged = given === etag;
    tally(unchanged ? "gh api (304)" : "gh api (200)");
    const stdout = `HTTP/2.0 ${unchanged ? "304 Not Modified" : "200 OK"}\nEtag: ${etag}\r\nX-Ratelimit-Remaining: 5000\r\nX-Ratelimit-Reset: 9999999999\r\n\r\n${unchanged ? "" : body}`;
    return { code: unchanged ? 1 : 0, stdout, stderr: "" };
  };

  const command = async (cmd: string[]) => {
    if (cmd[0] === "git") {
      const at = cmd.indexOf("-C");
      return git(cmd[at + 1]!, cmd.slice(at + 2));
    }
    const value = (flag: string) => cmd[cmd.indexOf(flag) + 1]!;
    if (cmd[1] === "api") return rest(cmd[3]!, cmd.includes("-H") ? value("-H").replace("If-None-Match: ", "") : undefined);
    if (cmd[2] === "list") {
      tally("gh pr list");
      return ok(JSON.stringify(pulls.filter((pull) => pull.repo === value("-R") && pull.ref === value("--head")).map(graphqlPull)));
    }
    tally("gh pr view");
    return ok(JSON.stringify(graphqlPull(pulls.find((pull) => urlOf(pull) === cmd[3])!)));
  };

  const clock = { now: 0 };
  const source = {
    conversations: () => [{ id: "c1", title: "会話1", running: false, replying: false }],
    events: () => ({ events, damaged: false }),
    isRunning: () => false,
    waiting: () => 0,
  };
  const attention = new Attention(home, source, { roots: [projects], owner: "alice", command, now: () => clock.now });

  const hook = new Map<string, number>();
  const count = (kind: string, times: number) => hook.set(kind, (hook.get(kind) ?? 0) + times);
  const world = {
    github: { owner: "alice", commitEmail: "", trusted: ["alice"], ownRepos: [], privatePatterns: [] },
    home: root,
    view: async () => (count("hook の view", 1), { author: { login: "alice" }, comments: [] }),
    authors: async () => (count("hook の一覧", PAGES), ["alice"]),
  };
  const botCommands = ["gh issue view 1 -R alice/repo0", "gh pr list -R alice/repo0"];

  const hours: Record<string, number>[] = [];
  for (let hourNumber = 0; hourNumber < 2; hourNumber++) {
    gh.clear();
    hook.clear();
    for (let elapsed = 0; elapsed < HOUR; elapsed += POLL_MS) {
      clock.now = hourNumber * HOUR + elapsed;
      // 画面の /api/attention と同じ呼び方。
      attention.state();
      await attention.settled();
      if (bots > 0 && elapsed % 60_000 === 0) {
        // bot が動いている間は、毎分どこかの PR が更新される。
        for (const pull of pulls.filter((pull) => pull.state === "OPEN").slice(0, bots)) pull.updated = pulls.length + clock.now / 1000;
        for (let i = 0; i < bots * COMMANDS_PER_BOT_PER_MINUTE; i++) {
          const line = botCommands[i % botCommands.length]!;
          await trustRuling(line, root, world);
          tally("bot 自身の gh", line.includes(" list ") ? PAGES : 1);
        }
      }
    }
    const all = Object.fromEntries([...gh, ...hook]);
    const sum = (...keys: string[]) => keys.reduce((total, key) => total + (all[key] ?? 0), 0);
    hours.push({
      ...all,
      "表示の gh 起動": sum("gh pr list", "gh pr view", "gh api (200)", "gh api (304)"),
      "表示の GraphQL ポイント（換算）": sum("gh pr list", "gh pr view"),
      "表示の REST ポイント（200 の数）": sum("gh api (200)"),
      "GraphQL ポイント合計（換算）": sum("gh pr list", "gh pr view", "hook の view", "hook の一覧", "bot 自身の gh"),
    });
    // 前後で同じ仕事をしたかは、確認待ちの内訳で比べる。
    const items: { kind: string; check?: string }[] = attention.state().items;
    for (const { kind, check } of items) {
      const key = `確認待ち ${kind}${check ? ` ${check}` : ""}`;
      hours.at(-1)![key] = (hours.at(-1)![key] ?? 0) + 1;
    }
  }
  rmSync(root, { recursive: true, force: true });
  return hours;
}

for (const [name, bots] of [["何もしていないとき", 0], [`bot が${BOTS}体`, BOTS]] as const) {
  const [first, second] = await measure(bots);
  console.log(`## ${name}`);
  console.log("起動直後の1時間", first);
  console.log("次の1時間", second);
}
