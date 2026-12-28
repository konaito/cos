import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Letter, TurnRequest, TurnResult } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { Crew, type CrewState } from "../src/server/crew.ts";
import { EventLogs } from "../src/server/events.ts";
import { floorOf } from "../src/server/floor.ts";
import type { LogEvent } from "../src/shared/protocol.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

type Script = (request: TurnRequest, start: (prompt: string) => Promise<void>) => Promise<Partial<TurnResult> | void>;

function setup(script: Script, home?: string) {
  const root = home ?? mkdtempSync(join(tmpdir(), "cos-session-"));
  if (!home) roots.push(root);
  const config: Config = { ...loadConfig({ home: root, space: join(root, "space"), settingsFile: join(root, "config.json"), agentsRoot: join(import.meta.dir, "..") }), camHome: undefined, tracker: undefined, bashGuard: undefined };
  const turn = async (_config: Config, request: TurnRequest): Promise<TurnResult> => {
    const tools = (request.desk?.instance as unknown as { _registeredTools: Record<string, { handler: (input: object, extra: object) => Promise<unknown> }> } | undefined)?._registeredTools;
    const start = async (prompt: string) => void (await tools!.start_bot!.handler({ bot: "researcher", title: prompt, prompt }, {}));
    const out = await script(request, start);
    return { status: "done", text: "", sessionId: "s", durationMs: 1, rounds: 1, made: [], unread: [] as Letter[], ...out };
  };
  const ports = { turn, link: async () => ({ state: "none" as const }) };
  const manager = new ConversationManager(config, new EventLogs(), ports);
  return { config, manager, ports, root };
}

const textsOf = (request: TurnRequest) => request.letters.map((item) => item.text);
const of = <K extends LogEvent["kind"]>(events: LogEvent[], kind: K) => events.filter((event): event is Extract<LogEvent, { kind: K }> => event.kind === kind);

describe("読まれずに終わった文", () => {
  test("待たせることを記録に残し、サーバーを立て直しても次の1通と一緒に渡す", async () => {
    const first = setup(async (request) => ({ status: "usage_limit", unread: request.letters }));
    const { id } = first.manager.create();
    first.manager.send(id, "1通め");
    await first.manager.settled(id);
    expect(of(first.manager.log(id).read(), "run_finished")[0]).toMatchObject({ held: true, carried: [{ text: "1通め" }] });

    const seen: string[][] = [];
    const second = setup(async (request) => void seen.push(textsOf(request)), first.root);
    await second.manager.recover();
    await second.manager.settled(id);
    expect(seen).toEqual([]);
    second.manager.send(id, "2通め");
    await second.manager.settled(id);
    expect(seen).toEqual([["1通め", "2通め"]]);
  });

  test("渡し直した返事がサーバーと一緒に止まっても、失わない", async () => {
    const hung = Promise.withResolvers<void>();
    let count = 0;
    const first = setup(async (request) => {
      if (count++ === 0) return { status: "usage_limit", unread: request.letters };
      await hung.promise;
    });
    const { id } = first.manager.create();
    first.manager.send(id, "1通め");
    await first.manager.settled(id);
    first.manager.send(id, "2通め");

    const seen: string[][] = [];
    const second = setup(async (request) => void seen.push(textsOf(request)), first.root);
    await second.manager.recover();
    await second.manager.settled(id);
    expect(seen).toEqual([["1通め"]]);
    hung.resolve();
    await first.manager.settled(id);
  });

  test("止まった bot に届いていない追加の指示は、数えて知らせる", async () => {
    const { manager } = setup(async (request, start) => {
      if (request.bot === "researcher") return { status: "error", detail: "落ちた", unread: request.letters };
      if (textsOf(request).includes("頼む")) await start("調べる");
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    expect(of(manager.log(id).read(), "job_finished")[0]!.reply).toContain("届いていない文が1件");
  });
});

describe("bot の始まりと終わりの失敗", () => {
  test("後片付けが失敗しても、bot は終わって知らせが届く", async () => {
    const { manager, config } = setup(async (request, start) => {
      if (request.bot === "researcher") return { text: "調べた" };
      if (textsOf(request).includes("頼む")) await start("調べる");
    });
    floorOf(config).runs.end = async () => {
      throw new Error("disk full");
    };
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    const [finished] = of(manager.log(id).read(), "job_finished");
    expect(finished).toMatchObject({ status: "done" });
    expect(finished!.reply).toContain("disk full");
    expect(of(manager.log(id).read(), "notices").length).toBe(1);
  });

  test("設定を読めず始められない bot は、動いているままにしない", async () => {
    const { manager, config } = setup(async (request, start) => {
      if (!textsOf(request).includes("頼む")) return;
      writeFileSync(config.settingsFile, "{");
      await start("調べる");
    });
    const { id } = manager.create();
    manager.send(id, "頼む");
    await manager.settled(id);
    const [finished] = of(manager.log(id).read(), "job_finished");
    expect(finished).toMatchObject({ status: "error" });
    expect(finished!.reply).toContain("始められなかった");
  });

  test("job_finished の後で控えを保存できずに落ちた bot は、動いている扱いにしない", () => {
    const { config, ports } = setup(async () => {});
    let state: CrewState = { bots: [{ id: "b-1", bot: "researcher", title: "t", startedAt: new Date().toISOString(), status: "running", made: [] }] };
    const log = new EventLogs().open(join(config.home, "stale.jsonl"));
    new Crew("c", config, { ...ports, log, load: () => state, save: (patch) => void (state = { ...state, ...patch }) }).recover();
    expect(state.bots![0]!.status).toBe("aborted");
  });
});

test("返事の後始末で失敗しても、サーバーを落とさず、次の1通を受ける", async () => {
  const { config, ports } = setup(async () => {});
  let broken = true;
  let state: CrewState = {};
  const log = new EventLogs().open(join(config.home, "broken.jsonl"));
  const crew = new Crew("c", config, {
    ...ports,
    log,
    load: () => state,
    save: (patch) => {
      if (broken && patch.lastStatus) throw new Error("保存できない");
      state = { ...state, ...patch };
    },
  });
  crew.send("1通め", "m1");
  await crew.settled();
  broken = false;
  crew.send("2通め", "m2");
  await crew.settled();
  expect(of(log.read(), "run_finished").length).toBe(2);
});
