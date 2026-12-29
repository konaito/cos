// 入口の CoS が手元のコマンドを自分で打てることと、残る制限。
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolViolation } from "../src/server/access.ts";
import { approvalsDir } from "../src/server/approvals.ts";
import { currentPolicy, sessionOptions, type TurnRequest, type TurnResult } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { EventLogs } from "../src/server/events.ts";
import { floorOf } from "../src/server/floor.ts";
import { confineScript } from "../src/server/guard.ts";
import { CHECK, installConfine } from "../src/server/confine.ts";
import { controlFile, updateDir, writeJson } from "../src/server/updatefiles.ts";
import { ENTRANCE_AGENT } from "../src/shared/protocol.ts";
import { NOREPLY, policy, ROOT, type HookOutput } from "./support.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function configIn(): Config {
  const root = mkdtempSync(join(tmpdir(), "cos-entrance-"));
  roots.push(root);
  const base = loadConfig({ home: root, space: join(root, "space"), settingsFile: join(root, "config.json"), agentsRoot: ROOT });
  return { ...base, camHome: undefined, tracker: undefined, bashGuard: undefined, github: { owner: "alice", commitEmail: NOREPLY, trusted: ["alice"], ownRepos: ["alice/cos-app"], privatePatterns: [] } };
}

// claude を起動せずに、CoS の返事に登録する hook を全部通して、断った理由をつなげて返す。押されるのを待つ hook は、すぐに打ち切る。
async function refused(config: Config, byOwner: boolean, tool_name: string, tool_input: object): Promise<string | undefined> {
  const options = sessionOptions(config, "/bin/false", { bot: ENTRANCE_AGENT, policy: currentPolicy(config), byOwner: () => byOwner });
  const gone = AbortSignal.timeout(20);
  const reasons: string[] = [];
  for (const { matcher, hooks } of options.hooks!.PreToolUse!) {
    if (matcher !== undefined && !new RegExp(`^(${matcher})$`).test(tool_name)) continue;
    for (const hook of hooks) {
      const input = { hook_event_name: "PreToolUse", agent_type: ENTRANCE_AGENT, tool_name, tool_input, cwd: config.space } as never;
      const output = (await hook(input, "t", { signal: gone })) as HookOutput;
      if (output.hookSpecificOutput?.permissionDecision === "deny") reasons.push(output.hookSpecificOutput.permissionDecisionReason!);
    }
  }
  return reasons.join("\n") || undefined;
}
const bash = (config: Config, command: string, byOwner = true) => refused(config, byOwner, "Bash", { command });

describe("入口の CoS の手元の道具", () => {
  const verdict = (tool: string, byOwner: boolean) => toolViolation(tool, {}, "/tmp", ENTRANCE_AGENT, true, policy, byOwner);

  test("定義に Bash と Read がある", () => {
    expect(policy.of(ENTRANCE_AGENT).tools).toEqual(expect.arrayContaining(["Bash", "Read"]));
  });
  test("持ち主の文が届いた返事でだけ、Bash と Read が通る", () => {
    for (const tool of ["Bash", "Read"]) {
      expect(verdict(tool, true)).toBeUndefined();
      expect(verdict(tool, false)).toContain("知らせだけで始まった");
    }
    // 返事の種類が分からなければ通さない。
    expect(toolViolation("Bash", {}, "/tmp", ENTRANCE_AGENT, true, policy)).toBeString();
  });
  test("ほかの道具は、持ち主の返事でも使わない。割り振りの道具はどちらでも使える", () => {
    for (const tool of ["Write", "Edit", "Grep", "Glob", "WebFetch", "WebSearch", "Agent"]) expect(verdict(tool, true)).toBeString();
    expect(verdict("mcp__cos__start_bot", false)).toBeUndefined();
  });

  test.each([
    "git config --global pull.rebase true",
    "git config --global --get user.name",
    "mkdir -p ~/Downloads/old && mv ~/Downloads/a.zip ~/Downloads/old/",
    "rm ~/Downloads/a.zip",
    "git -C ~/projects/app worktree remove ~/projects/app.wt/fix",
    "git -C ~/projects/app branch -D old",
    "open -a Safari",
  ])("持ち主の返事では通り、知らせの返事では止まる: %s", async (command) => {
    const config = configIn();
    expect(await bash(config, command)).toBeUndefined();
    expect(await bash(config, command, false)).toContain("知らせだけで始まった");
  });

  test("設定、定義の置き場、控え、更新の置き場には、持ち主の返事でも書けない", async () => {
    const config = configIn();
    for (const command of [
      `echo '{}' > ${config.settingsFile}`,
      `echo x >> ${join(config.agentsRoot, ".claude/agents/cos.md")}`,
      `cat ${approvalsDir(config.home)}/key`,
      `echo x > ${updateDir(config.home)}/approval.json`,
      "bun run updater approve abc123",
    ]) expect(await bash(config, command)).toBeString();
    for (const dir of [approvalsDir(config.home), updateDir(config.home)]) expect(await refused(config, true, "Read", { file_path: join(dir, "key") })).toBeString();
  });

  const PRESSED = [
    "gh repo create alice/x --public",
    "gh repo edit alice/x --visibility public",
    "gh repo delete alice/x --yes",
    "gh api -X DELETE repos/alice/cos-app/git/refs/heads/old",
    "git push origin --delete old",
    "gog drive delete abc",
    "wrangler deploy",
    "bun run deploy",
  ];

  test.each(PRESSED)("公開、削除、本番反映は、持ち主が画面で押すまで動かず、押すと通る: %s", async (command) => {
    const config = configIn();
    const { permits } = floorOf(config);
    expect(await bash(config, command)).toContain("許可待ち");
    expect(permits.list()).toMatchObject([{ bot: ENTRANCE_AGENT, command }]);
    permits.decide(permits.list()[0]!.id, true);
    expect(await bash(config, command)).toBeUndefined();
    // 許可は1回だけ。
    expect(await bash(config, command)).toContain("許可待ち");
  });

  test("知らせだけの返事では、公開、削除、本番反映は許可待ちも出さずに断る", async () => {
    const config = configIn();
    for (const command of PRESSED) expect(await bash(config, command, false)).toContain("知らせだけで始まった");
    expect(floorOf(config).permits.list()).toEqual([]);
  });

  test("マージと、押す必要の無い public への公開は、持ち主の返事でも通らない", async () => {
    const config = configIn();
    expect(await bash(config, "gh gist create --public notes.md")).toContain("public");
    expect(await bash(config, "gh pr merge 1 -R alice/x --squash")).toContain("マージするのは dev-manager");
    expect(floorOf(config).permits.list()).toEqual([]);
  });

  // bot は既定で柵が無いので、CoS の柵が一緒に外れていないかを、hook ごとに1つずつ見る。
  test("持ち主の返事でも、持ち主でない人の文の抜き取り、定義の置き場、記憶の hook が掛かる", async () => {
    const config = configIn();
    expect(await bash(config, "gh api graphql -f query=x")).toContain("誰が書いた文か");
    expect(await bash(config, `rm ${join(config.agentsRoot, "src/server/access.ts")}`)).toContain("定義とサーバーのコード");
    expect(await bash(config, `echo x > ${join(config.space, ".claude/agent-memory/researcher/MEMORY.md")}`)).toContain("記憶");
  });

  test("知らせの返事では、ファイルを読む Read も止まる", async () => {
    const config = configIn();
    const input = { file_path: join(config.space, "note.txt") };
    expect(await refused(config, true, "Read", input)).toBeUndefined();
    expect(await refused(config, false, "Read", input)).toContain("知らせだけで始まった");
  });

  // access が none でも、Bash を持つ CoS は OS の包みの中で動かす。
  test.skipIf(process.platform !== "darwin")("CoS の Bash は、定義の置き場を開けない包みを通る", () => {
    const config = configIn();
    installConfine(config.home);
    const options = sessionOptions(config, "/bin/false", { bot: ENTRANCE_AGENT, policy: currentPolicy(config) });
    expect(options.env!.CLAUDE_CODE_SHELL_PREFIX).toBe(confineScript(config.home));
    expect(options.env!.COS_CONFINE_PROFILE).toContain("deny file-read-data");
    expect(JSON.stringify(options.settings)).toContain(CHECK);
  });
});

type Script = (request: TurnRequest) => Promise<void | Partial<TurnResult>>;

function world(script: Script) {
  const config = configIn();
  const turn = async (_config: Config, request: TurnRequest): Promise<TurnResult> => {
    const sessionId = request.resume ?? "s-1";
    request.onSession?.({ sessionId, agents: [] });
    const ended = await script(request);
    return { sessionId, durationMs: 1, rounds: 1, made: [], status: "done", text: "", unread: [], ...ended };
  };
  const manager = new ConversationManager(config, new EventLogs(), { turn, link: async () => ({ state: "none" }) });
  const { gate } = floorOf(config);
  const control = (mode: "drain" | "pause", holding: boolean) => {
    writeJson(controlFile(config.home), { id: "x", mode, until: holding ? Date.now() + 60_000 : 0 });
    gate.sync(() => manager.busy());
  };
  return { manager, control };
}

const startBot = async (request: TurnRequest) => {
  const tools = (request.desk!.instance as unknown as { _registeredTools: Record<string, { handler: (input: object, extra: object) => Promise<unknown> }> })._registeredTools;
  await tools.start_bot!.handler({ bot: "researcher", title: "調べ", prompt: "調べて" }, {});
};

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw new Error("2秒待っても、その状態にならなかった");
}

describe("返事に持ち主の文が届いたか", () => {
  // 最初の返事で bot を立て、bot を終わらせて、知らせで始まる返事を reply に渡す。
  async function afterNotice(reply: Script) {
    const hold = Promise.withResolvers<void>();
    const seen: boolean[] = [];
    let replies = 0;
    const w = world(async (request) => {
      if (request.bot !== ENTRANCE_AGENT) return void (await hold.promise);
      seen.push(request.byOwner!());
      if (++replies === 1) return startBot(request);
      return reply(request);
    });
    const { id } = w.manager.create();
    w.manager.send(id, "頼む");
    await until(() => !w.manager.get(id)!.replying);
    return { ...w, id, seen, end: () => hold.resolve() };
  }

  test("持ち主の文で始まった返事では立ち、知らせだけで始まった返事では立たない", async () => {
    const w = await afterNotice(async () => {});
    w.end();
    await w.manager.settled(w.id);
    expect(w.seen).toEqual([true, false]);
  });

  test("知らせの返事の途中で届いた持ち主の文は、読まれてから数える", async () => {
    const got: boolean[] = [];
    const sent = Promise.withResolvers<void>();
    const running = Promise.withResolvers<void>();
    const w = await afterNotice(async ({ byOwner, more, onRead }) => {
      if (got.length > 0) return;
      got.push(byOwner!());
      running.resolve();
      await sent.promise;
      const added = more!();
      got.push(byOwner!());
      onRead!(added);
      got.push(byOwner!());
    });
    w.end();
    await running.promise;
    w.manager.send(w.id, "それもやって");
    sent.resolve();
    await w.manager.settled(w.id);
    expect(got).toEqual([false, false, true]);
  });

  test("読まれずに持ち越した持ち主の文で始まる返事では立つ", async () => {
    const sent = Promise.withResolvers<void>();
    const running = Promise.withResolvers<void>();
    let replies = 0;
    const w = await afterNotice(async ({ more }) => {
      if (++replies > 1) return;
      running.resolve();
      await sent.promise;
      return { unread: more!() };
    });
    w.end();
    await running.promise;
    w.manager.send(w.id, "それもやって");
    sent.resolve();
    await w.manager.settled(w.id);
    expect(w.seen).toEqual([true, false, true]);
  });

  test.each([true, false])("更新で止めた返事の続きは、止める前のまま（持ち主の文で始まった: %p）", async (owner) => {
    let w: Awaited<ReturnType<typeof afterNotice>> | ReturnType<typeof world>;
    const seen: boolean[] = [];
    const pause: Script = async (request) => {
      seen.push(request.byOwner!());
      if (seen.length > 1) return;
      w.control("pause", true);
      return { status: "aborted", paused: true };
    };
    if (owner) {
      w = world(pause);
      const { id } = w.manager.create();
      w.manager.send(id, "頼む");
    } else {
      const notice = await afterNotice(pause);
      w = notice;
      notice.end();
    }
    await until(() => seen.length === 1 && w.manager.list().every((conversation) => !conversation.replying));
    w.control("pause", false);
    await until(() => seen.length === 2);
    expect(seen).toEqual([owner, owner]);
  });
});
