import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Claims, type ClaimResult, claimRunner } from "../src/server/claims.ts";
import type { Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { EventLogs } from "../src/server/events.ts";

const ok: ClaimResult = { code: 0, text: "担当を取った" };

function fake(reply: (args: string[], call: number) => ClaimResult | Promise<ClaimResult> = () => ok) {
  const calls: string[][] = [];
  const saved: string[][] = [];
  const make = (leftovers: string[] = []) =>
    new Claims(
      "cos:c-1:t1",
      async (args) => {
        calls.push(args);
        return reply(args, calls.length);
      },
      (sessions) => saved.push(sessions),
      leftovers,
      0,
    );
  return { calls, saved, make };
}

describe("担当の控え", () => {
  test("取った担当は、終わりに同じセッションで外す", async () => {
    const { calls, saved, make } = fake();
    const claims = make();
    expect((await claims.claim("alice/x", 3)).code).toBe(0);
    expect(await claims.releaseAll()).toEqual([]);
    expect(calls).toEqual([
      ["claim", "alice/x#3", "--session", "cos:c-1:t1:x-3"],
      ["release", "--session", "cos:c-1:t1:x-3"],
    ]);
    expect(saved).toEqual([["cos:c-1:t1:x-3"], []]);
  });

  test("取る前に控えるので、取っている途中でサーバーが落ちても次に外せる", async () => {
    const { saved, make } = fake(() => new Promise(() => {}));
    void make().claim("alice/x", 3);
    await Bun.sleep(0);
    expect(saved).toEqual([["cos:c-1:t1:x-3"]]);
  });

  test("取っている途中で止められたら、取り終わるのを待ってから外す", async () => {
    let finish = (_: ClaimResult) => {};
    const { calls, make } = fake((args) => (args[0] === "claim" ? new Promise((resolve) => (finish = resolve)) : ok));
    const claims = make();
    const taking = claims.claim("alice/x", 3);
    const releasing = claims.releaseAll();
    await Bun.sleep(5);
    expect(calls.map(([verb]) => verb)).toEqual(["claim"]);
    finish(ok);
    await Promise.all([taking, releasing]);
    expect(calls.map(([verb]) => verb)).toEqual(["claim", "release"]);
  });

  test("担当を取らなかった1通では 台帳を呼ばない", async () => {
    const { calls, make } = fake();
    await make().releaseAll();
    expect(calls).toEqual([]);
  });

  test("ほかの担当がいた issue は外さない", async () => {
    const { calls, make } = fake(() => ({ code: 2, text: "既に担当がいる" }));
    const claims = make();
    expect((await claims.claim("alice/x", 3)).code).toBe(2);
    await claims.releaseAll();
    expect(calls.map(([verb]) => verb)).toEqual(["claim"]);
  });

  test("同じ issue は1回だけ取り、終わった後は取らない", async () => {
    const { calls, make } = fake();
    const claims = make();
    await Promise.all([claims.claim("alice/x", 3), claims.claim("alice/X", 3)]);
    expect(calls.length).toBe(1);
    await claims.releaseAll();
    expect((await claims.claim("alice/x", 4)).code).toBe(1);
  });

  test("外せないときは3回試し、控えに残す", async () => {
    const { calls, saved, make } = fake((args) => (args[0] === "release" ? { code: 1, text: "gh が落ちた" } : ok));
    const claims = make(["cos:c-1:t0:x-1"]);
    expect(await claims.releaseAll()).toEqual(["cos:c-1:t0:x-1"]);
    expect(calls.length).toBe(3);
    expect(saved).toEqual([]);
  });
});

test("サーバーを立てたとき、自分の会話の控えに残った担当だけを外す", async () => {
  const home = mkdtempSync(join(tmpdir(), "cos-claims-"));
  const script = join(home, "tracker.ts");
  const called = join(home, "called.txt");
  writeFileSync(script, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(called)}, process.argv.slice(2).join(" ") + "\\n");\n`);
  const manager = new ConversationManager({ home, space: home, maxBots: 2, tracker: { script, aliases: [], reads: [] } } as unknown as Config, new EventLogs());
  const left = manager.create();
  manager.create();
  const file = join(home, "conversations", `${left.id}.json`);
  writeFileSync(file, JSON.stringify({ ...(await Bun.file(file).json()), claims: ["cos:old:t:x-1"] }));
  await manager.releaseLeftovers();
  expect(await Bun.file(called).text()).toBe("release --session cos:old:t:x-1\n");
  expect((await Bun.file(file).json()).claims).toBeUndefined();
  expect(manager.get(left.id)).not.toHaveProperty("claims");
});

test("台帳の終了コードと、両方の出力を返す", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cos-tracker-"));
  const script = join(dir, "tracker.ts");
  writeFileSync(script, 'console.log("a"); console.error("b"); process.exit(2);');
  expect(await claimRunner(script, dir)([])).toEqual({ code: 2, text: "a\nb" });
});
