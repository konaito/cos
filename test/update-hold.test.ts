// 後回しと、サーバーを立て直しても失わないこと。
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { BotRuns } from "../src/server/botruns.ts";
import { Claims, type HeldClaims } from "../src/server/claims.ts";
import { currentPolicy, runTurn, type TurnRequest, type TurnResult } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { RESUME_TEXT } from "../src/server/crewtext.ts";
import { samplesOf } from "../src/server/display.ts";
import { EventLogs } from "../src/server/events.ts";
import { floorOf } from "../src/server/floor.ts";
import { PAUSED } from "../src/server/gate.ts";
import { letter } from "../src/server/mail.ts";
import { controlFile, writeJson } from "../src/server/updatefiles.ts";
import { applyEvents, EMPTY_TIMELINE } from "../src/web/model/timeline.ts";
import { jobsOf } from "../src/web/model/queries.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

type Turn = TurnRequest & { text: string; use: (tool: string, input: object) => Promise<{ text: string; isError: boolean }> };
type Script = (turn: Turn) => Promise<string | void | { unread: TurnRequest["letters"]; paused?: true }>;

const temp = () => {
  const root = mkdtempSync(join(tmpdir(), "cos-hold-"));
  roots.push(root);
  return root;
};

// started が false の1体は、Claude Code が始まる前の状態で script を待つ。
function world(script: Script, root = temp(), started: (request: TurnRequest) => boolean = () => true, tracker?: Config["tracker"], maxBots?: number) {
  const config: Config = { ...loadConfig({ home: root, space: join(root, "space"), settingsFile: join(root, "config.json"), agentsRoot: join(import.meta.dir, "..") }), camHome: undefined, tracker, bashGuard: undefined, maxBots };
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
    const ended = typeof text === "object" ? text : { unread: [] };
    return { sessionId, durationMs: 1, rounds: 1, made: [], status: ended.paused ? "aborted" : "done", text: typeof text === "string" ? text : "", ...ended };
  };
  const manager = new ConversationManager(config, new EventLogs(), { turn, link: async () => ({ state: "none" }) });
  const { gate } = floorOf(config);
  const control = (holding: boolean) => {
    writeJson(controlFile(root), { id: "x", mode: "drain", until: holding ? Date.now() + 60_000 : 0 });
    gate.sync(() => manager.busy());
  };
  // 更新役の指示。動いている返事と bot を止める。
  const pause = () => {
    writeJson(controlFile(root), { id: "x", mode: "pause", until: Date.now() + 60_000 });
    gate.sync(() => manager.busy());
  };
  return { manager, turns, root, gate, control, pause };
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
const DEV_IMPL = { bot: "skill-publisher", title: "公開", prompt: "公開" };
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
    expect(notices).not.toContain("届いていないメッセージ");
  });

  test("読んだと分かる前に止まった指示は、次に渡し直す", async () => {
    const { got, notices } = await crashAfterTelling(false);
    expect(got).toEqual(["PR を作って\n状況を教えて"]);
    expect(notices).toContain("届いていないメッセージが1件あります");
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

describe("更新のために止めて、続きから動かす", () => {
  // 合図が来るまで道具の区切りをくり返し、来たら区切りで番を終える。cut なら、区切りが来ないまま打ち切られる。
  const work = async ({ pause, resume, letters }: Turn, by: "asked" | "cut" = "asked") => {
    if (resume !== undefined && letters[0]!.text === RESUME_TEXT) return "続きから終わった";
    if (!pause![by].aborted) await new Promise((resolve) => pause![by].addEventListener("abort", resolve, { once: true }));
    return { unread: [], paused: true as const };
  };
  const DEV = { bot: "dev-manager", title: "開発", prompt: "開発" };

  test("動いているマネージャーと下の bot は、立て直した後に、それぞれの続きから終わって1回だけ報告する", async () => {
    const before = world(async (turn) => {
      if (turn.bot === "implementer") return work(turn);
      if (turn.bot === "dev-manager") return void (await turn.use("start_bot", { bot: "implementer", title: "実装", prompt: "実装" }));
      if (turn.text === "頼む") await turn.use("start_bot", DEV);
    });
    const { id } = before.manager.create();
    before.manager.send(id, "頼む");
    await until(() => before.turns.length === 3 && !before.manager.get(id)!.replying);
    before.pause();
    await until(() => !before.manager.busy());
    expect(before.manager.jobs().map((job) => job.status)).toEqual(["running", "running"]);
    expect(before.manager.pausedBots().size).toBe(2);
    before.manager.send(id, "聞こえる？");

    const got: string[] = [];
    const after = world(async (turn) => {
      got.push(`${turn.bot} ${turn.resume}: ${turn.text}`);
      if (turn.bot === "implementer") return work(turn);
      return turn.bot === "dev-manager" ? "まとめた" : undefined;
    }, copyOf(before.root));
    await after.manager.recover();
    await until(() => got.length === 4 && !after.manager.busy());
    expect(after.manager.jobs().map((job) => job.status)).toEqual(["done", "done"]);
    const session = (bot: string) => before.turns.findIndex((turn) => turn.bot === bot) + 1;
    expect(got).toContain(`implementer s-${session("implementer")}: ${RESUME_TEXT}`);
    expect(got).toContain("cos s-1: 聞こえる？");
    expect(got.filter((line) => line.startsWith("dev-manager") && line.includes("続きから終わった"))).toHaveLength(1);
    expect(got.filter((line) => line.startsWith("cos") && line.includes("まとめた"))).toHaveLength(1);
    expect(after.manager.log(id).read().filter((event) => event.kind === "job_finished")).toHaveLength(2);
    expect(after.manager.pausedBots().size).toBe(0);
  });

  test("途中の CoS の返事は、更新で止めたと記録し、続きから1回だけ始まる。待ちの文も一緒に渡る", async () => {
    const before = world((turn) => work(turn));
    const { id } = before.manager.create();
    before.manager.send(id, "頼む");
    await until(() => before.turns.length === 1);
    before.pause();
    await until(() => !before.manager.busy());
    expect(before.manager.log(id).read().at(-1)).toMatchObject({ kind: "run_finished", status: "aborted", paused: true });
    expect(await restart(before.root, id)).toEqual([RESUME_TEXT]);
    before.manager.send(id, "次の依頼");
    expect(await restart(before.root, id)).toEqual([`${RESUME_TEXT}\n次の依頼`]);
  });

  test("サーバーを立て直さずに後回しが解けても、続きから動く", async () => {
    const w = world((turn) => (turn.bot === "cos" ? (turn.text === "頼む" ? turn.use("start_bot", START).then(() => {}) : Promise.resolve()) : work(turn)));
    const { id } = w.manager.create();
    w.manager.send(id, "頼む");
    await until(() => w.turns.length === 2 && !w.manager.get(id)!.replying);
    w.pause();
    await until(() => !w.manager.busy());
    expect(w.manager.get(id)!.running).toBe(true);
    w.control(false);
    await w.manager.settled(id);
    expect(w.manager.jobs()[0]).toMatchObject({ status: "done", reply: "続きから終わった" });
  });

  test("道具の区切りが来なければ、待つ長さを過ぎた所で打ち切る", async () => {
    const w = world((turn) => work(turn, "cut"));
    w.gate.graceMs = 50;
    const { id } = w.manager.create();
    w.manager.send(id, "頼む");
    await until(() => w.turns.length === 1);
    w.pause();
    expect(w.manager.busy()).toBe(true);
    await until(() => !w.manager.busy());
    expect(await restart(w.root, id)).toEqual([RESUME_TEXT]);
  });

  test("空きを待っている bot と、まだ始まっていない bot も失わない", async () => {
    // 上限を8にして、9体目を空き待ちにする。
    const before = world(async (turn) => {
      if (turn.bot !== "cos") return work(turn);
      for (let n = 1; n <= 9; n++) await turn.use("start_bot", { ...START, title: `${n}`, prompt: `依頼${n}` });
    }, undefined, undefined, undefined, 8);
    const { id } = before.manager.create();
    before.manager.send(id, "頼む");
    await until(() => before.turns.length === 9 && !before.manager.get(id)!.replying);
    before.pause();
    await until(() => !before.manager.busy());
    const got: string[] = [];
    const after = world(async (turn) => void (turn.bot === "cos" || got.push(turn.text)), copyOf(before.root), undefined, undefined, 8);
    await after.manager.recover();
    await until(() => got.length === 9 && !after.manager.busy());
    expect(got.filter((text) => text === RESUME_TEXT)).toHaveLength(8);
    expect(got).toContain("依頼9");
  });

  test("止めてある間に持ち主が止めた bot は、立て直した後も動かない", async () => {
    const before = world(async (turn) => {
      if (turn.bot === "implementer") return work(turn);
      if (turn.bot === "dev-manager") return void (await turn.use("start_bot", { bot: "implementer", title: "実装", prompt: "実装" }));
      await turn.use("start_bot", DEV);
    });
    const { id } = before.manager.create();
    before.manager.send(id, "頼む");
    await until(() => before.turns.length === 3 && !before.manager.get(id)!.replying);
    before.pause();
    await until(() => !before.manager.busy());
    expect(before.manager.stop(id, "all")).toBe(true);
    await before.manager.settled(id);
    expect(before.manager.jobs().map((job) => job.status)).toEqual(["aborted", "aborted"]);
    const after = world(async () => {}, copyOf(before.root));
    await after.manager.recover();
    await after.manager.settled(id);
    expect(after.turns).toEqual([]);
  });

  test("止めてある返事を持ち主が止めると、次に送るまで続けない", async () => {
    const before = world((turn) => work(turn));
    const { id } = before.manager.create();
    before.manager.send(id, "頼む");
    await until(() => before.turns.length === 1);
    before.pause();
    await until(() => !before.manager.busy());
    expect(before.manager.stop(id, "reply")).toBe(true);
    expect(await restart(before.root, id)).toEqual([]);
  });

  test("ターン数の上限と、記録する動いた時間は、止める前の分も数える", async () => {
    const before = world(async (turn) => (turn.bot === "cos" ? void (await turn.use("start_bot", START)) : work(turn)));
    const { id } = before.manager.create();
    before.manager.send(id, "頼む");
    await until(() => before.turns.length === 2 && !before.manager.get(id)!.replying);
    await Bun.sleep(30);
    before.pause();
    await until(() => !before.manager.busy());
    const after = world(async (turn) => (turn.bot === "cos" ? undefined : "終わり"), copyOf(before.root));
    await after.manager.recover();
    await until(() => after.turns.length === 2 && !after.manager.busy());
    const limits = [before, after].map(({ turns }) => turns.find((turn) => turn.bot === "researcher")!.maxTurns!);
    expect(limits[1]).toBe(limits[0]! - 1);
    const ended = after.manager.log(id).read().find((event) => event.kind === "job_finished");
    expect(ended?.durationMs).toBeGreaterThanOrEqual(30);
  });

  test("番の途中で止めたマネージャーは残りで続け、次の知らせで起きた番は数え直す", async () => {
    const before = world(async (turn) => {
      if (turn.bot === "implementer") return work(turn);
      if (turn.bot === "cos") return void (await turn.use("start_bot", DEV));
      await turn.use("start_bot", { bot: "implementer", title: "実装", prompt: "実装" });
      return work(turn);
    });
    const { id } = before.manager.create();
    before.manager.send(id, "頼む");
    await until(() => before.turns.length === 3 && !before.manager.get(id)!.replying);
    before.pause();
    await until(() => !before.manager.busy());
    const continued = Promise.withResolvers<void>();
    const after = world(async ({ bot }) => {
      if (bot === "implementer") await continued.promise;
      if (bot === "dev-manager") continued.resolve();
    }, copyOf(before.root));
    await after.manager.recover();
    await after.manager.settled(id);
    const full = before.turns.find((turn) => turn.bot === "dev-manager")!.maxTurns!;
    expect(after.turns.filter((turn) => turn.bot === "dev-manager").map((turn) => turn.maxTurns)).toEqual([full - 1, full]);
  });

  test.each([
    ["番の残りだけを引き継ぐ", () => ({ turnRest: 2 }), () => [2], "done"],
    ["前の版が残した合計の残りは読まない", () => ({ turnRest: undefined, turnsLeft: 2 }), (full: number) => [full], "done"],
    ["使った合計は引き継ぐ", (full: number) => ({ spent: full * 10 - 3, turnRest: undefined }), () => [3], "done"],
    ["合計を使い切っていれば動かさずに止める", (full: number) => ({ spent: full * 10 }), () => [], "max_turns"],
  ] as const)("更新で止めた bot は、%s", async (_name, patch, budgets, status) => {
    const before = world(async (turn) => (turn.bot === "cos" ? void (await turn.use("start_bot", START)) : work(turn)));
    const { id } = before.manager.create();
    before.manager.send(id, "頼む");
    await until(() => before.turns.length === 2 && !before.manager.get(id)!.replying);
    before.pause();
    await until(() => !before.manager.busy());
    const full = before.turns[1]!.maxTurns!;
    const root = copyOf(before.root);
    const file = join(root, "conversations", `${id}.json`);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    Object.assign(saved.bots[0].paused, patch(full));
    writeFileSync(file, JSON.stringify(saved));
    const after = world(async () => {}, root);
    await after.manager.recover();
    await after.manager.settled(id);
    expect(after.turns.filter((turn) => turn.bot === "researcher").map((turn) => turn.maxTurns!)).toEqual([...budgets(full)]);
    expect(after.manager.jobs().find((job) => job.botId === "researcher")!.status).toBe(status);
  });

  test("止める前に何日動いていても、続きは時間で止まらない", async () => {
    const before = world(async (turn) => (turn.bot === "cos" ? void (await turn.use("start_bot", START)) : work(turn)));
    const { id } = before.manager.create();
    before.manager.send(id, "頼む");
    await until(() => before.turns.length === 2 && !before.manager.get(id)!.replying);
    before.pause();
    await until(() => !before.manager.busy());
    const root = copyOf(before.root);
    const file = join(root, "conversations", `${id}.json`);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    const week = 7 * 24 * 60 * 60_000;
    expect(saved.bots[0].paused.ranMs).toBeGreaterThanOrEqual(0);
    saved.bots[0].paused.ranMs = week;
    writeFileSync(file, JSON.stringify(saved));
    const after = world(async (turn) => {
      if (turn.bot === "cos") return;
      await Bun.sleep(20);
      return "終わり";
    }, root);
    await after.manager.recover();
    await until(() => after.turns.length === 2 && !after.manager.busy());
    const ended = after.manager.log(id).read().find((event) => event.kind === "job_finished");
    expect(ended).toMatchObject({ status: "done" });
    expect(ended?.durationMs).toBeGreaterThanOrEqual(week);
  });

  test("止めて続きから動いた bot は、所要時間の実績に1件だけ数え、止まっていた時間を足さず、カードの見込みも変えない", async () => {
    const before = world(async (turn) => (turn.bot === "cos" ? void (await turn.use("start_bot", START)) : work(turn)));
    const { id } = before.manager.create();
    before.manager.send(id, "頼む");
    await until(() => before.turns.length === 2 && !before.manager.get(id)!.replying);
    before.pause();
    await until(() => !before.manager.busy());
    const root = copyOf(before.root);
    const file = join(root, "conversations", `${id}.json`);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    const ranMs = 60 * 60_000;
    saved.bots[0].paused.ranMs = ranMs;
    writeFileSync(file, JSON.stringify(saved));
    await Bun.sleep(50);
    const continuedAt = Date.now();
    const after = world(async (turn) => (turn.bot === "cos" ? undefined : "終わり"), root);
    await after.manager.recover();
    await until(() => after.turns.length === 2 && !after.manager.busy());
    const log = [...after.manager.log(id).read()];
    const jobEvents = log.filter((event) => event.kind === "job_started" || event.kind === "job_resumed" || event.kind === "job_finished");
    expect(jobEvents.map((event) => event.kind)).toEqual(["job_started", "job_finished"]);
    const samples = samplesOf(log);
    expect(samples).toEqual([{ botId: "researcher", followUp: false, ms: expect.any(Number) }]);
    expect(samples[0]!.ms).toBeGreaterThanOrEqual(ranMs);
    expect(samples[0]!.ms).toBeLessThanOrEqual(ranMs + Date.now() - continuedAt);
    const jobIn = (events: typeof log) => applyEvents(EMPTY_TIMELINE, events).items.flatMap((item) => (item.kind === "run" ? jobsOf(item) : []))[0];
    expect(jobIn(log.filter((event) => event.kind !== "job_finished"))).toMatchObject({ status: "running", estimate: { count: 0 } });
    expect(jobIn(log)).toMatchObject({ status: "done", estimate: { count: 0 }, durationMs: samples[0]!.ms });
  });
});

describe("止めてある間に片付けない物", () => {
  test("取った担当は持ったまま渡り、台帳に聞き直さず、同じ担当のほかの bot は断る", async () => {
    const asked: string[] = [];
    const run = async (args: string[]) => (asked.push(args.join(" ")), { code: 0, text: "" });
    const board = new Map();
    const first = new Claims("cos:c-1:b-1-x", run, () => {}, [], 1, board);
    await first.claim("alice/demo", 7, "b-2");
    const held = JSON.parse(JSON.stringify(first.suspend())) as HeldClaims;
    expect(board.size).toBe(0);
    const second = new Claims(held.id, run, () => {}, [], 1, board);
    second.resume(held);
    expect((await second.claim("alice/demo", 7, "b-3")).code).toBe(2);
    expect((await second.claim("alice/demo", 7, "b-2")).code).toBe(0);
    expect(asked).toHaveLength(1);
    expect(await second.releaseAll()).toEqual([]);
    expect(asked[1]).toStartWith("release --session cos:c-1:b-1-x:demo-7");
  });

  test("止めてある bot の担当は、外し残しとして外さない", async () => {
    const tracker = join(temp(), "tracker.ts");
    const log = `${tracker}.log`;
    writeFileSync(tracker, `require("fs").appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n")`);
    const settings = { script: tracker, aliases: [], reads: [] };
    const before = world(async (turn) => {
      if (turn.bot === "cos") return void (await turn.use("start_bot", DEV_IMPL));
      await turn.claims!.claim("alice/demo", 7, turn.id);
      if (!turn.pause!.asked.aborted) await new Promise((resolve) => turn.pause!.asked.addEventListener("abort", resolve, { once: true }));
      return { unread: [], paused: true as const };
    }, temp(), () => true, settings);
    const { id } = before.manager.create();
    before.manager.send(id, "頼む");
    await until(() => existsSync(log) && !before.manager.get(id)!.replying);
    before.pause();
    await until(() => !before.manager.busy());
    let during = "";
    const after = world(async (turn) => {
      if (turn.bot !== "cos") during = readFileSync(log, "utf8");
    }, copyOf(before.root), () => true, settings);
    await after.manager.recover();
    await until(() => readFileSync(log, "utf8").includes("release"));
    await after.manager.settled(id);
    expect(during.trim().split("\n")).toEqual([expect.stringMatching(/^claim /)]);
  });

  test("書きかけの記憶の写しは、立て直しの片付けでも、続きの始まりでも消えない", async () => {
    const config = loadConfig({ home: temp(), agentsRoot: join(import.meta.dir, "..") });
    const settings = { ...config, space: join(config.home, "space") };
    const policy = currentPolicy(settings);
    const bot = policy.agents.find((agent) => policy.of(agent.name).memoryDir !== undefined)!.name;
    const { memoryDir } = policy.of(bot);
    const copyIn = (text: string) => /記憶の写し: (.*)\/$/m.exec(text)![1]!;
    const copy = copyIn(new BotRuns(settings).begin({ id: "b-1", bot }, policy));
    writeFileSync(join(copy, "MEMORY.md"), "書きかけ\n");
    const runs = new BotRuns(settings);
    await runs.recover(policy, new Set(["b-1"]));
    expect(copyIn(runs.begin({ id: "b-1", bot, resumed: true }, policy))).toBe(copy);
    expect(readFileSync(join(copy, "MEMORY.md"), "utf8")).toBe("書きかけ\n");
    await runs.end("b-1");
    expect(readFileSync(join(memoryDir!, "MEMORY.md"), "utf8")).toBe("書きかけ\n");
  });
});

describe("runTurn を更新のために止める", () => {
  type Hook = (input: object) => Promise<{ continue?: boolean; hookSpecificOutput?: { permissionDecision?: string } }>;
  type Options = { abortController: AbortController; hooks: Record<"PreToolUse" | "PostToolUse", { hooks: Hook[] }[]> };
  async function run(flow: (options: Options, asked: AbortController, cut: AbortController, first: string) => AsyncGenerator<object>) {
    const root = temp();
    const config = { ...loadConfig({ home: root, space: join(root, "space"), settingsFile: join(root, "config.json"), agentsRoot: join(import.meta.dir, "..") }), camHome: undefined, tracker: undefined, bashGuard: undefined };
    const [asked, cut] = [new AbortController(), new AbortController()];
    const ask = (({ prompt, options }: { prompt: AsyncIterable<{ uuid: string }>; options: Options }) =>
      (async function* () {
        const first = (await prompt[Symbol.asyncIterator]().next()).value!.uuid;
        yield { type: "system", subtype: "init", session_id: "s-1", model: "m", agents: [], apiKeySource: "none", mcp_servers: [], user_message_uuids: [first] };
        yield* flow(options, asked, cut, first);
      })()) as unknown as typeof query;
    return runTurn(config, { bot: "cos", policy: currentPolicy(config), letters: [letter("頼む")], signal: new AbortController().signal, pause: { asked: asked.signal, cut: cut.signal }, onEvent: () => {} }, { ask, graceMs: 50 });
  }
  const end = (reason: string) => ({ type: "result", subtype: "success", is_error: false, result: "", num_turns: 1, terminal_reason: reason });

  test("合図の後は、次の道具を動かさず、終わった道具の後で番を終える", async () => {
    const answers: unknown[] = [];
    const result = await run(async function* (options, asked) {
      const [before, after] = [options.hooks.PreToolUse.at(-1)!.hooks[0]!, options.hooks.PostToolUse[0]!.hooks[0]!];
      answers.push(await before({}), await after({}));
      asked.abort(PAUSED);
      answers.push(await before({}), await after({}));
      yield end("hook_stopped");
    });
    expect(answers).toEqual([{}, {}, expect.objectContaining({ continue: false, hookSpecificOutput: expect.objectContaining({ permissionDecision: "deny" }) }), expect.objectContaining({ continue: false })]);
    expect(result).toMatchObject({ status: "aborted", paused: true, sessionId: "s-1", unread: [] });
  });

  test("打ち切りの合図で、道具の途中でも止まる", async () => {
    const result = await run(async function* (_options, _asked, cut) {
      setTimeout(() => cut.abort(PAUSED), 5);
      await forever();
    });
    expect(result).toMatchObject({ status: "aborted", paused: true, sessionId: "s-1" });
  });

  test("合図が来ても、最後まで終えた返事と利用上限は、そのままの結果にする", async () => {
    const done = await run(async function* (_options, asked) {
      asked.abort(PAUSED);
      yield end("completed");
    });
    expect([done.status, done.paused]).toEqual(["done", undefined]);
    const limited = await run(async function* (options, asked) {
      asked.abort(PAUSED);
      await options.hooks.PostToolUse[0]!.hooks[0]!({});
      yield { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour" } };
    });
    expect([limited.status, limited.paused]).toEqual(["usage_limit", undefined]);
  });
});
