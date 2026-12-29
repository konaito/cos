// 後回しと、サーバーを立て直しても失わないこと。
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { currentPolicy, runTurn, type TurnRequest, type TurnResult } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { EventLogs } from "../src/server/events.ts";
import { floorOf } from "../src/server/floor.ts";
import { letter } from "../src/server/mail.ts";
import { controlFile, writeJson } from "../src/server/updatefiles.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

type Turn = TurnRequest & { text: string; use: (tool: string, input: object) => Promise<{ text: string; isError: boolean }> };
type Script = (turn: Turn) => Promise<string | void | { unread: TurnRequest["letters"] }>;

const temp = () => {
  const root = mkdtempSync(join(tmpdir(), "cos-hold-"));
  roots.push(root);
  return root;
};

// started が false の1体は、Claude Code が始まる前の状態で script を待つ。
function world(script: Script, root = temp(), started: (request: TurnRequest) => boolean = () => true) {
  const config: Config = { ...loadConfig({ home: root, space: join(root, "space"), settingsFile: join(root, "config.json"), agentsRoot: join(import.meta.dir, "..") }), camHome: undefined, tracker: undefined, bashGuard: undefined };
  const turns: TurnRequest[] = [];
  const turn = async (_config: Config, request: TurnRequest): Promise<TurnResult> => {
    turns.push(request);
    const sessionId = request.resume ?? `s-${turns.length}`;
    if (started(request)) request.onSession?.({ sessionId, agents: [] });
    const tools = (request.desk?.instance as unknown as { _registeredTools: Record<string, { handler: (input: object, extra: object) => Promise<{ content: { text: string }[]; isError?: boolean }> }> } | undefined)?._registeredTools;
    const text = await script({
      ...request,
      text: request.letters.map((letter) => letter.text).join("\n"),
      use: async (tool, input) => {
        const { content, isError } = await tools![tool]!.handler(input, {});
        return { text: content[0]!.text, isError: isError === true };
      },
    });
    return { sessionId, durationMs: 1, rounds: 1, made: [], unread: typeof text === "object" ? text.unread : [], status: "done", text: typeof text === "string" ? text : "" };
  };
  const manager = new ConversationManager(config, new EventLogs(), { turn, link: async () => ({ state: "none" }) });
  const { gate } = floorOf(config);
  const control = (holding: boolean) => {
    writeJson(controlFile(root), { id: "x", mode: "drain", until: holding ? Date.now() + 60_000 : 0 });
    gate.sync(() => manager.busy());
  };
  return { manager, turns, root, control };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw new Error("2秒待っても、その状態にならなかった");
}
const forever = () => new Promise<never>(() => {});
const copyOf = (root: string) => {
  const home = temp();
  cpSync(root, home, { recursive: true });
  rmSync(controlFile(home), { force: true });
  return home;
};
const START = { bot: "researcher", title: "調べ", prompt: "調べてほしい" };
const idOf = (text: string) => /id=([\w-]+)/.exec(text)![1]!;

// 頼むと bot を1体立てる CoS。bot は hold が解けるまで動く。
async function deferred() {
  const hold = Promise.withResolvers<void>();
  const before = world(async ({ bot, text, use }) => {
    if (bot === "researcher") {
      await hold.promise;
      return "調べた";
    }
    if (text === "頼む") await use("start_bot", START);
  });
  const { id } = before.manager.create();
  before.manager.send(id, "頼む");
  await until(() => !before.manager.get(id)!.replying);
  before.control(true);
  hold.resolve();
  await before.manager.settled(id);
  return { before, id };
}

async function restart(root: string, id: string) {
  const got: string[] = [];
  const after = world(async ({ text }) => void got.push(text), copyOf(root));
  await after.manager.recover();
  await after.manager.settled(id);
  return got;
}

describe("更新のための後回し", () => {
  test("動いている bot と下の bot は最後まで動き、新しい依頼と知らせは後で始まる", async () => {
    const hold = Promise.withResolvers<void>();
    const got: string[] = [];
    const w = world(async ({ bot, text, use }) => {
      if (bot === "implementer") return "実装した";
      if (bot === "dev-manager") {
        if (text !== "開発") return "まとめた";
        await hold.promise;
        await use("start_bot", { bot: "implementer", title: "実装", prompt: "実装" });
        return "";
      }
      got.push(text);
      if (text === "頼む") await use("start_bot", { bot: "dev-manager", title: "開発", prompt: "開発" });
    });
    const { id } = w.manager.create();
    w.manager.send(id, "頼む");
    await until(() => !w.manager.get(id)!.replying);
    w.control(true);
    w.manager.send(id, "次の依頼");
    hold.resolve();
    await w.manager.settled(id);
    expect(w.manager.jobs().map((job) => job.status)).toEqual(["done", "done"]);
    expect([got.length, w.manager.busy()]).toEqual([1, false]);

    w.control(false);
    await w.manager.settled(id);
    expect(got).toHaveLength(2);
    expect(got[1]).toContain("サーバーからの知らせ");
    expect(got[1]).toEndWith("次の依頼");
  });

  test("後回しにした依頼と知らせは、立て直した後に操作なしで1回だけ始まる", async () => {
    const { before, id } = await deferred();
    before.manager.send(id, "次の依頼", "m-2");
    const got = await restart(before.root, id);
    expect(got).toHaveLength(1);
    expect(got[0]).toContain("調べた");
    expect(got[0]).toEndWith("次の依頼");
  });

  test("知らせだけが後回しになっても、立て直した後に CoS が起きる", async () => {
    const { before, id } = await deferred();
    expect(await restart(before.root, id)).toEqual([expect.stringContaining("調べた")]);
  });
});

describe("立て直しで失わない", () => {
  test("読まれなかった文を後回しにしたまま立て直すと、操作なしで1回だけ渡る", async () => {
    const go = Promise.withResolvers<void>();
    const before = world(async ({ more }) => {
      await go.promise;
      const unread = more!();
      before.control(true);
      return { unread };
    });
    const { id } = before.manager.create();
    before.manager.send(id, "頼む");
    await until(() => before.turns.length === 1);
    before.manager.send(id, "足した文");
    go.resolve();
    await before.manager.settled(id);
    expect(await restart(before.root, id)).toEqual(["足した文"]);
  });

  test("始まる前に2回続けて止まっても、依頼は1回だけ渡る", async () => {
    const first = world(forever, temp(), () => false);
    const { id } = first.manager.create();
    first.manager.send(id, "頼む");
    await until(() => first.turns.length === 1);
    const second = world(forever, copyOf(first.root), () => false);
    await second.manager.recover();
    await until(() => second.turns.length === 1);
    expect(await restart(second.root, id)).toEqual(["頼む"]);
  });

  test("始まる前の bot は、同じ依頼で自動で始める。始まっていた bot は始め直さず、CoS も勝手に動かさない", async () => {
    const before = world(
      async ({ bot, use }) => {
        if (bot !== "cos") return forever();
        for (const title of ["始まった", "まだ"]) await use("start_bot", { ...START, title, prompt: title });
      },
      temp(),
      (request) => request.letters[0]!.text !== "まだ",
    );
    const { id } = before.manager.create();
    before.manager.send(id, "頼む");
    await until(() => before.turns.length === 3 && !before.manager.get(id)!.replying);
    const started = before.manager.jobs().find((job) => job.description === "始まった")!.jobId;

    const prompts: string[] = [];
    const refused: boolean[] = [];
    const after = world(async ({ bot, text, use }) => {
      if (bot === "researcher") return void prompts.push(text);
      if (refused.length > 0) return;
      refused.push((await use("tell_bot", { id: started, text: "続けて" })).isError);
      refused.push((await use("start_bot", START)).isError);
    }, copyOf(before.root));
    await after.manager.recover();
    await after.manager.settled(id);
    expect(prompts).toEqual(["まだ"]);
    expect(refused).toEqual([true, true]);
  });

  test("bot がまだ受け取っていない追加の指示は、続きを頼んだときに一緒に届く", async () => {
    let worker = "";
    const before = world(async ({ bot, text, use }) => {
      if (bot === "researcher") return forever();
      if (text === "頼む") worker = idOf((await use("start_bot", START)).text);
      else await use("tell_bot", { id: worker, text: "追加の指示" });
    });
    const { id } = before.manager.create();
    before.manager.send(id, "頼む");
    await until(() => before.turns.length === 2 && !before.manager.get(id)!.replying);
    before.manager.send(id, "足す");
    await until(() => !before.manager.get(id)!.replying);

    const got: string[] = [];
    const after = world(async ({ bot, text, use }) => {
      if (bot === "researcher") return void got.push(text);
      if (text.endsWith("続けて")) await use("tell_bot", { id: worker, text: "もう一度" });
    }, copyOf(before.root));
    await after.manager.recover();
    await after.manager.settled(id);
    expect(got).toEqual([]);
    after.manager.send(id, "続けて");
    await after.manager.settled(id);
    expect(got).toEqual(["追加の指示\nもう一度"]);
  });

  test("Claude Code が始まる前に止まった CoS への依頼は、渡し直す。2回立て直しても1回だけ", async () => {
    const before = world(forever, temp(), () => false);
    const { id } = before.manager.create();
    before.manager.send(id, "頼む");
    await until(() => before.turns.length === 1);
    const got: string[] = [];
    const home = copyOf(before.root);
    for (let i = 0; i < 2; i++) {
      const after = world(async ({ text }) => void got.push(text), home);
      await after.manager.recover();
      await after.manager.settled(id);
    }
    expect(got).toEqual(["頼む"]);
  });
});

describe("bot が読んだ文は、立て直しの後に渡し直さない", () => {
  test("Claude Code が読んだと返した文は、返事の終わりを待たずに知らせる", async () => {
    const config = world(forever).root;
    const settings = { ...loadConfig({ home: config, space: join(config, "space"), settingsFile: join(config, "config.json"), agentsRoot: join(import.meta.dir, "..") }), camHome: undefined, tracker: undefined, bashGuard: undefined };
    const seen: string[][] = [];
    const late = [letter("PR を作って")];
    const ask = (({ prompt }: { prompt: AsyncIterable<{ uuid: string }> }) =>
      (async function* () {
        const input = prompt[Symbol.asyncIterator]();
        const first = (await input.next()).value!.uuid;
        yield { type: "system", subtype: "init", session_id: "s-1", model: "m", agents: [], apiKeySource: "none", mcp_servers: [], user_message_uuids: [first] } as unknown as SDKMessage;
        await options.more!();
        const second = (await input.next()).value!.uuid;
        yield { type: "system", subtype: "status", status: "requesting", user_message_uuids: [first, second] } as unknown as SDKMessage;
        seen.push(["返事の途中"]);
        yield { type: "result", subtype: "success", is_error: false, result: "", num_turns: 1, user_message_uuids: [first, second] } as unknown as SDKMessage;
      })()) as unknown as typeof query;
    const added = [late];
    // 道具の区切りの代わりに、流れの中から more を呼ぶ。
    const options = { more: undefined as undefined | (() => Promise<unknown>) };
    const spy = ((args: { prompt: AsyncIterable<{ uuid: string }>; options: { hooks: { PostToolUse: { hooks: (() => Promise<unknown>)[] }[] } } }) => {
      options.more = args.options.hooks.PostToolUse[0]!.hooks[0]!;
      return ask(args as never);
    }) as unknown as typeof query;
    await runTurn(
      settings,
      { bot: "cos", policy: currentPolicy(settings), letters: [letter("頼む")], more: () => added.shift() ?? [], onRead: (letters) => seen.push(letters.map((each) => each.text)), signal: new AbortController().signal, onEvent: () => {} },
      { ask: spy },
    );
    expect(seen).toEqual([["頼む"], ["PR を作って"], ["返事の途中"]]);
  });

  // 足した指示を bot が受け取り、read なら読んだと返したところで、サーバーが止まる。
  async function crashAfterTelling(read: boolean) {
    let worker = "";
    const received = Promise.withResolvers<void>();
    const told = Promise.withResolvers<void>();
    const before = world(async ({ bot, text, use, more, onRead }) => {
      if (bot === "researcher") {
        await told.promise;
        const added = more!();
        if (read) onRead!(added);
        received.resolve();
        return forever();
      }
      if (text === "頼む") worker = idOf((await use("start_bot", START)).text);
      else await use("tell_bot", { id: worker, text: "PR を作って" });
    });
    const { id } = before.manager.create();
    before.manager.send(id, "頼む");
    await until(() => before.turns.length === 2 && !before.manager.get(id)!.replying);
    before.manager.send(id, "足す");
    await until(() => !before.manager.get(id)!.replying);
    told.resolve();
    await received.promise;

    const got: string[] = [];
    const notices: string[] = [];
    const after = world(async ({ bot, text, use }) => {
      if (bot === "researcher") return void got.push(text);
      notices.push(text);
      if (text.endsWith("状況を教えて")) await use("tell_bot", { id: worker, text: "状況を教えて" });
    }, copyOf(before.root));
    await after.manager.recover();
    await after.manager.settled(id);
    after.manager.send(id, "状況を教えて");
    await after.manager.settled(id);
    return { got, notices: notices.join("\n") };
  }

  test("読んだ指示は控えから消え、二度は届かない", async () => {
    const { got, notices } = await crashAfterTelling(true);
    expect(got).toEqual(["状況を教えて"]);
    expect(notices).not.toContain("届いていない文");
  });

  test("読んだと分かる前に止まった指示は、次に渡し直す", async () => {
    const { got, notices } = await crashAfterTelling(false);
    expect(got).toEqual(["PR を作って\n状況を教えて"]);
    expect(notices).toContain("届いていない文が1件ある");
  });

  test("マネージャーが読んだ、下の bot の終了の知らせも渡し直さない", async () => {
    let manager = "";
    const read = Promise.withResolvers<void>();
    const before = world(async ({ bot, text, use, more, onRead }) => {
      if (bot === "implementer") return "PR を出した";
      if (bot === "dev-manager") {
        await use("start_bot", { bot: "implementer", title: "実装", prompt: "実装" });
        let added = more!();
        while (added.length === 0) {
          await Bun.sleep(5);
          added = more!();
        }
        onRead!(added);
        read.resolve();
        return forever();
      }
      if (text === "頼む") manager = idOf((await use("start_bot", { bot: "dev-manager", title: "開発", prompt: "開発" })).text);
    });
    const { id } = before.manager.create();
    before.manager.send(id, "頼む");
    await read.promise;
    await until(() => !before.manager.get(id)!.replying);

    const got: string[] = [];
    const after = world(async ({ bot, text, use }) => {
      if (bot === "dev-manager") return void got.push(text);
      if (text.endsWith("続けて")) await use("tell_bot", { id: manager, text: "続けて" });
    }, copyOf(before.root));
    await after.manager.recover();
    await after.manager.settled(id);
    after.manager.send(id, "続けて");
    await after.manager.settled(id);
    expect(got).toEqual(["続けて"]);
  });
});
