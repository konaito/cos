import { startup } from "@anthropic-ai/claude-agent-sdk";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import { currentPolicy } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { floorOf } from "../src/server/floor.ts";
import { createFetch } from "../src/server/http.ts";
import { ModelChoices } from "../src/server/models.ts";
import { WarmSlot, warmOf } from "../src/server/warm.ts";
import { WARM_PATH } from "../src/shared/launcher.ts";
import { ROOT } from "./support.ts";

// 混んだ Mac では、偽の Claude Code を立てるだけで数秒かかる。
setDefaultTimeout(30_000);
const root = mkdtempSync(join(tmpdir(), "cos-warm-"));
const place = join(root, "fake");
const claude = join(root, "claude");
mkdirSync(place, { recursive: true });
writeFileSync(claude, `#!/bin/sh\nexport FAKE_CLAUDE_DIR=${place}\nexport CLAUDE_CONFIG_DIR=${join(root, "claude-config")}\nexec ${process.execPath} ${join(ROOT, "test/fake-claude.ts")} "$@"\n`);
chmodSync(claude, 0o755);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const configOf = (name: string): Config => ({ ...loadConfig({ home: join(root, name), space: join(root, name, "space"), settingsFile: join(root, name, "config.json"), agentsRoot: ROOT }), camHome: undefined, claude, tracker: undefined, bashGuard: undefined });

// サーバーが立てた claude の pid。
function watched(config: Config): number[] {
  const { processes } = floorOf(config);
  const spawn = processes.spawn.bind(processes);
  const pids: number[] = [];
  processes.spawn = (...args) => {
    const child = spawn(...args);
    pids.push((child as unknown as { pid: number }).pid);
    return child;
  };
  return pids;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 1_200 && !done(); i++) await Bun.sleep(20);
  expect(done()).toBe(true);
}

const marks = () => readdirSync(tmpdir()).filter((name) => name.startsWith("cos-confine-"));

function slotOf(name: string, ttlMs?: number) {
  const config = configOf(name);
  const pids = watched(config);
  let ready = 0;
  const start: typeof startup = async (params) => {
    const warmed = await startup(params);
    ready++;
    return warmed;
  };
  const slot = new WarmSlot(config, start, ttlMs);
  const models = new ModelChoices(config);
  const prepare = (limited = false) => slot.prepare(models, () => limited);
  const started = () => until(() => ready > 0);
  const take = () => slot.take(currentPolicy(config), undefined, floorOf(config).load);
  return { config, pids, slot, prepare, started, take };
}

describe("先に起こす Claude Code", () => {
  test("何度頼んでも1本だけで、捨てるとプロセスも目印も残らない", async () => {
    const before = new Set(marks());
    const { pids, slot, prepare, started } = slotOf("one");
    await Promise.all([prepare(), prepare()]);
    await started();
    await prepare();
    expect(pids.length).toBe(1);
    expect(alive(pids[0]!)).toBe(true);
    slot.drop();
    await until(() => !alive(pids[0]!) && marks().every((mark) => before.has(mark)));
    expect(slot.holding).toBe(false);
    expect(existsSync(join(place, "prompts"))).toBe(false);
  });

  test("寿命が来たら終わらせる", async () => {
    const { pids, slot, prepare } = slotOf("ttl", 200);
    await prepare();
    await until(() => !slot.holding && !alive(pids[0]!));
  });

  test("利用上限、後回し、claude でないプロバイダーの間は起こさない", async () => {
    const limited = slotOf("limited");
    await limited.prepare(true);
    const held = slotOf("held");
    const { gate } = floorOf(held.config);
    Object.defineProperty(gate, "holding", { get: () => true });
    await held.prepare();
    const codex = slotOf("codex");
    await codex.slot.prepare({ resolve: async () => ({ provider: "codex" }) } as unknown as ModelChoices, () => false);
    for (const { pids, slot } of [limited, held, codex]) {
      expect(pids).toEqual([]);
      expect(slot.holding).toBe(false);
    }
  });

  test("起こしている間に捨てたら、残さない", async () => {
    const { pids, slot, prepare } = slotOf("early");
    const preparing = prepare();
    slot.drop();
    await preparing;
    expect(slot.holding).toBe(false);
    await until(() => pids.every((pid) => !alive(pid)));
  });

  test("起こし終わっていない分は、待たずに捨てる", async () => {
    const { pids, prepare, take } = slotOf("cold");
    await prepare();
    const began = Date.now();
    expect(take()).toBeUndefined();
    await until(() => !alive(pids[0]!));
    // SDK の中断を待つと約3秒残る。
    expect(Date.now() - began).toBeLessThan(2500);
  });

  test("引き取る前に落ちた分は使わない", async () => {
    const { pids, prepare, started, take } = slotOf("died");
    await prepare();
    await started();
    process.kill(-pids[0]!, "SIGKILL");
    await until(() => !alive(pids[0]!));
    await Bun.sleep(100);
    expect(take()).toBeUndefined();
  });

  test("起こした後に設定が変わった分は使わない", async () => {
    const { config, pids, prepare, started, take } = slotOf("changed");
    await prepare();
    await started();
    mkdirSync(join(config.settingsFile, ".."), { recursive: true });
    writeFileSync(config.settingsFile, JSON.stringify({ bots: { progress: { access: "fenced" } } }));
    expect(take()).toBeUndefined();
    await until(() => !alive(pids[0]!));
  });
});

describe("ランチャーの準備の口", () => {
  const config = configOf("server");
  const pids = watched(config);
  const app = new App(config);
  const fetched = createFetch(app, join(root, "no-web"));
  const origin = `http://127.0.0.1:${config.port}`;
  const post = async (path: string, body: unknown) => fetched(new Request(`${origin}${path}`, { method: "POST", headers: { host: `127.0.0.1:${config.port}`, origin, "content-type": "application/json" }, body: JSON.stringify(body) }));
  const warmed = () => until(() => warmOf(config).holding && readdirSync(join(root, "claude-config", "projects")).length > 0);

  test("準備だけでは会話も記録もできず、捨てるとプロセスが残らない", async () => {
    expect((await post(WARM_PATH, {})).status).toBe(202);
    await warmed();
    await post(WARM_PATH, { drop: true });
    await until(() => pids.every((pid) => !alive(pid)));
    expect(app.conversations.list()).toEqual([]);
    const projects = join(root, "claude-config", "projects");
    expect(readdirSync(projects).flatMap((dir) => readdirSync(join(projects, dir)))).toEqual([]);
    expect(app.conversations.busy()).toBe(false);
  });

  test("起こしておいた1本の道具と hook は、引き取った会話につながる", async () => {
    writeFileSync(join(place, "finish"), "");
    await post(WARM_PATH, { drop: true });
    const before = pids.length;
    await post(WARM_PATH, {});
    await until(() => warmOf(config).ready);
    const warm = pids[before]!;
    const { id } = (await (await post("/api/conversations", {})).json()) as { id: string };
    await post(`/api/conversations/${id}/messages`, { text: "頼む" });
    await until(() => app.conversations.log(id).read().some((event) => event.kind === "job_finished"));
    await app.conversations.settled(id);
    expect(app.conversations.log(id).read().flatMap((event) => (event.kind === "job_started" ? [event.botId] : []))).toEqual(["progress"]);
    // 返事をしたのが、先に起こした1本。
    const replies = readFileSync(join(place, "prompts"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { agent: string; text: string; pid: number });
    expect(replies.find((reply) => reply.agent === "cos" && reply.text === "頼む")?.pid).toBe(warm);
  });

  test("起こしておいた1本の返事も、止めるとプロセスまで終わる", async () => {
    await post(WARM_PATH, { drop: true });
    const before = pids.length;
    await post(WARM_PATH, {});
    await until(() => warmOf(config).ready);
    const warm = pids[before]!;
    const { id } = (await (await post("/api/conversations", {})).json()) as { id: string };
    await post(`/api/conversations/${id}/messages`, { text: "返事をしない" });
    await until(() => app.conversations.log(id).read().some((event) => event.kind === "run_started"));
    await post(`/api/conversations/${id}/stop`, {});
    await app.conversations.settled(id);
    expect(app.conversations.log(id).read().findLast((event) => event.kind === "run_finished")).toMatchObject({ status: "aborted" });
    await until(() => !alive(warm));
  });

  test("起こしておいた1本にも添えたファイルのパスが渡り、持ち主の文が届いた返事として Read できる", async () => {
    await post(WARM_PATH, { drop: true });
    const before = pids.length;
    await post(WARM_PATH, {});
    await until(() => warmOf(config).ready);
    const warm = pids[before]!;
    const { id } = (await (await post("/api/conversations", {})).json()) as { id: string };
    const file = { name: "[LINE] テスト相手とのトーク.txt", data: Buffer.from("合言葉は青いきりん").toString("base64") };
    await post(`/api/conversations/${id}/messages/files`, { text: "添付を読んで", files: [file] });
    await app.conversations.settled(id);
    const events = app.conversations.log(id).read();
    expect(events.flatMap((event) => (event.kind === "text" ? [event.text] : []))).toEqual(["読んだ: 合言葉は青いきりん"]);
    const replies = readFileSync(join(place, "prompts"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { text: string; pid: number });
    expect(replies.find((reply) => reply.text.endsWith("添付を読んで"))?.pid).toBe(warm);
  });

  test("新しい会話の1通目は、起こしておいた1本が返事をする", async () => {
    const before = pids.length;
    await post(WARM_PATH, {});
    await until(() => warmOf(config).ready);
    const { id } = (await (await post("/api/conversations", {})).json()) as { id: string };
    await post(`/api/conversations/${id}/messages`, { text: "おはよう" });
    await app.conversations.settled(id);
    const events = app.conversations.log(id).read();
    expect(events.flatMap((event) => (event.kind === "text" ? [event.text] : []))).toEqual(["答え: おはよう"]);
    // 2本目は、返事の後に会話の題を作る分。
    expect(pids.length - before).toBeLessThanOrEqual(2);
    expect(warmOf(config).holding).toBe(false);
  });
});
