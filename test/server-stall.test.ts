import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import { Attention } from "../src/server/attention.ts";
import { WorktreeScan } from "../src/server/attention-trail.ts";
import { loadConfig } from "../src/server/config.ts";
import { createFetch } from "../src/server/http.ts";
import { findSession } from "../src/server/transcript.ts";
import type { LogEvent, PersistedBody } from "../src/shared/protocol.ts";
import { ROOT } from "./support.ts";

let home: string;
let app: App;
const before = process.env.CLAUDE_CONFIG_DIR;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cos-stall-"));
  app = new App(loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), agentsRoot: ROOT }));
});
afterEach(() => {
  if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = before;
  rmSync(home, { recursive: true, force: true });
});

const started = (jobId: string): PersistedBody => ({ kind: "job_started", jobId, botId: "implementer", description: "直す", prompt: "p", detached: true });
const finished = (jobId: string): PersistedBody => ({ kind: "job_finished", jobId, botId: "implementer", status: "done", reply: "" });

test("対応待ちは、控えも動いている bot も変わらない会話を読み直さず、変わったら読み直す", () => {
  let reads = 0;
  let revision = 1;
  let running = true;
  const log: LogEvent[] = [];
  const add = (body: PersistedBody) => {
    const event = { ...body, seq: log.length + 1, at: new Date(Date.UTC(2026, 0, 1, 0, 0, log.length)).toISOString() } as LogEvent;
    log.push(
      new Proxy(event, {
        get: (target, key) => {
          if (key === "kind") reads++;
          return Reflect.get(target, key);
        },
      }),
    );
    revision++;
  };
  add(started("j"));
  const attention = new Attention(
    home,
    {
      conversations: () => [{ id: "c1", title: "会話1", running, replying: false }],
      events: () => ({ events: log, revision, damaged: false }),
      isRunning: () => running,
      waiting: () => 0,
    },
    { roots: [], command: async () => ({ code: 1, stdout: "", stderr: "" }) },
  );
  const kinds = () => attention.state().items.map((item) => item.kind);

  expect(kinds()).toEqual([]);
  reads = 0;
  expect(attention.state().running.bots).toBe(1);
  expect(reads).toBe(0);

  running = false;
  expect(kinds()).toEqual(["failed"]);
  add(finished("j"));
  expect(kinds()).toEqual(["review"]);
});

test("bot の一覧と会話の一覧は、前に読んだ後の変化を出す", () => {
  const { id } = app.conversations.create();
  const log = app.conversations.log(id);
  log.append(started("j"));
  expect(app.conversations.jobs()).toMatchObject([{ jobId: "j", status: "aborted" }]);
  log.append(finished("j"));
  expect(app.conversations.jobs()).toMatchObject([{ jobId: "j", status: "done" }]);
  log.replace([{ at: new Date().toISOString(), body: started("k") }]);
  expect(app.conversations.jobs()).toMatchObject([{ jobId: "k" }]);

  const file = join(home, "conversations", `${id}.json`);
  const titles = () => app.conversations.list().map((conversation) => conversation.title);
  titles();
  writeFileSync(`${file}.new`, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), title: "替えた題" }));
  renameSync(`${file}.new`, file);
  expect(titles()).toEqual(["替えた題"]);
});

async function events(id: string, lastEventId?: string): Promise<{ ids: string[]; response: Response }> {
  const host = `127.0.0.1:${app.config.port}`;
  const response = await createFetch(app, join(home, "web"))(
    new Request(`http://${host}/api/conversations/${id}/events?after=0&brief=1`, { headers: { host, ...(lastEventId ? { "last-event-id": lastEventId } : {}) } }),
  );
  const reader = response.body!.getReader();
  let text = "";
  while (!text.includes("event: ready\n")) text += new TextDecoder().decode((await reader.read()).value);
  await reader.cancel();
  // 後回しの読み込みを、一時ディレクトリを消す前に終わらせる。
  await Bun.sleep(5);
  return { ids: [...text.matchAll(/^id: (.+)$/gm)].map((match) => match[1]!), response };
}

test("配信の返事は、ターミナルで続けた分の読み込みを待たずに返す", async () => {
  const { id } = app.conversations.create();
  let caught = 0;
  app.conversations.catchUp = async () => {
    caught++;
  };
  const host = `127.0.0.1:${app.config.port}`;
  const response = await createFetch(app, join(home, "web"))(new Request(`http://${host}/api/conversations/${id}/events?after=0`, { headers: { host } }));
  expect(caught).toBe(0);
  await Bun.sleep(5);
  expect(caught).toBe(1);
  await response.body!.cancel();
});

test("切れてつなぎ直すと、欠けも重なりも無く、続きだけが届く", async () => {
  const { id } = app.conversations.create();
  const log = app.conversations.log(id);
  log.append({ kind: "user", text: "一" });
  log.append({ kind: "run_finished", status: "done", durationMs: 1 });
  const first = await events(id);
  log.append({ kind: "text", text: "三" });
  log.append({ kind: "run_finished", status: "done", durationMs: 1 });
  const second = await events(id, first.ids.at(-1));
  expect([...first.ids, ...second.ids].map((each) => Number(each.split(":")[0]))).toEqual([1, 2, 3, 4]);
  expect(second.ids).toHaveLength(2);
});

test("記録のあるディレクトリが分かった後は、数千ある一覧を読まずに次の記録を見つける", () => {
  const root = join(home, "claude", "projects");
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  mkdirSync(join(root, "space"), { recursive: true });
  for (const sessionId of ids) writeFileSync(join(root, "space", `${sessionId}.jsonl`), "{}\n");
  process.env.CLAUDE_CONFIG_DIR = join(home, "claude");
  expect(findSession(ids[0]!).state).toBe("present");
  // 一覧は読めず、中のディレクトリには入れる。
  chmodSync(root, 0o100);
  try {
    expect(findSession(ids[1]!).state).toBe("present");
  } finally {
    chmodSync(root, 0o700);
  }
});

test("worktree の走査は、前の走査より後に作る命令があるときだけやり直す", () => {
  const repo = join(home, "repos", "demo");
  const worktree = (name: string) => {
    mkdirSync(join(repo, ".git", "worktrees", name), { recursive: true });
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(repo, ".git", "worktrees", name, "gitdir"), `${join(home, "repos", "demo.wt", name, ".git")}\n`);
    writeFileSync(join(repo, ".git", "worktrees", name, "HEAD"), `ref: refs/heads/${name}\n`);
  };
  const scan = new WorktreeScan([join(home, "repos")]);
  const names = (until: number) => scan.upTo(until, Date.now() + 1).linked.map(({ branch }) => branch);
  const old = () => scan.upTo(Date.now() - 60_000, Date.now() + 1).linked.map(({ branch }) => branch);
  worktree("one");
  expect(names(Date.now())).toEqual(["one"]);
  worktree("two");
  expect(old()).toEqual(["one"]);
  expect(names(Date.now()).sort()).toEqual(["one", "two"]);
});
