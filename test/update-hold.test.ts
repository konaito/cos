// 後回しと、サーバーを立て直しても失わないこと。
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnRequest, TurnResult } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { EventLogs } from "../src/server/events.ts";
import { floorOf } from "../src/server/floor.ts";
import { controlFile, writeJson } from "../src/server/updatefiles.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

type Turn = TurnRequest & { text: string; use: (tool: string, input: object) => Promise<{ text: string; isError: boolean }> };
type Script = (turn: Turn) => Promise<string | void>;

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
    return { sessionId, durationMs: 1, rounds: 1, made: [], unread: [], status: "done", text: text ?? "" };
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
