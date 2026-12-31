import { describe, expect, test } from "bun:test";
import { checkPr, type Command } from "../src/server/probe.ts";
import { Deferred, Pulls } from "../src/server/pulls.ts";

const RESET = 1_000_000;
const pull = (number: number, over: { state?: "open" | "closed"; merged?: boolean; ref?: string; sha?: string; updated?: string } = {}) => ({
  number,
  html_url: `https://github.com/alice/demo/pull/${number}`,
  state: over.state ?? "open",
  merged_at: over.merged ? "2026-01-01T00:00:00Z" : null,
  updated_at: over.updated ?? "2026-01-01T00:00:00Z",
  head: { sha: over.sha ?? `s${number}`, ref: over.ref ?? `b${number}` },
});

type Listed = ReturnType<typeof pull>;

// GitHub の代わり。内容が同じなら、ETag に当たって 304 を返す。
function github() {
  const world = { all: [] as Listed[], remaining: 5000, limited: false, down: false };
  const calls: { path: string; status: number }[] = [];
  const answer = (status: number, body: string, etag?: string) => ({
    code: status === 200 ? 0 : 1,
    stdout: `HTTP/2.0 ${status} X\n${etag ? `Etag: ${etag}\r\n` : ""}X-Ratelimit-Remaining: ${world.limited ? 0 : world.remaining}\r\nX-Ratelimit-Reset: ${RESET}\r\n\r\n${body}`,
    stderr: status === 200 ? "" : `gh: HTTP ${status}`,
  });
  const command: Command = async (cmd) => {
    const path = cmd[3]!;
    const url = new URL(path, "https://api.github.com/");
    const head = url.searchParams.get("head")?.split(":");
    const one = /pulls\/(\d+)$/.exec(url.pathname)?.[1];
    const found = one
      ? world.all.find((entry) => entry.number === Number(one))
      : [...world.all].filter((entry) => !head || (head[0] === "alice" && entry.head.ref === head[1])).sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 100);
    const body = JSON.stringify(found);
    const etag = `"${Bun.hash(body)}"`;
    const given = cmd[5]?.replace("If-None-Match: ", "");
    const status = world.down ? 502 : world.limited ? 403 : given === etag ? 304 : 200;
    calls.push({ path, status });
    return answer(status, status === 200 ? body : "", status === 200 ? etag : undefined);
  };
  return { world, calls, command };
}

function setup() {
  const hub = github();
  const clock = { now: 0 };
  return { ...hub, clock, pulls: new Pulls(hub.command, () => clock.now, "alice") };
}

describe("表示のための PR の読み取り", () => {
  test("同時の問い合わせは1回にまとめ、変化が無ければ 304 で手元の内容を返す", async () => {
    const { world, calls, clock, pulls } = setup();
    world.all = [pull(1), pull(2)];
    const [one, two] = await Promise.all([pulls.one("alice/demo", 1), pulls.one("Alice/Demo", 2)]);
    expect([one.state, two.headRefOid]).toEqual(["OPEN", "s2"]);
    expect(calls.map((call) => call.status)).toEqual([200]);
    clock.now += 60_000;
    expect((await pulls.one("alice/demo", 1)).state).toBe("OPEN");
    expect(calls.map((call) => call.status)).toEqual([200, 304]);
  });

  test("状態が変わると、次の読み直しで反映する", async () => {
    const { world, clock, pulls } = setup();
    world.all = [pull(1)];
    expect(await pulls.ofBranch("alice/demo", "b1")).toMatchObject([{ state: "OPEN" }]);
    world.all = [pull(1, { state: "closed", merged: true, updated: "2026-01-02T00:00:00Z" })];
    clock.now += 60_000;
    expect(await pulls.ofBranch("alice/demo", "b1")).toMatchObject([{ state: "MERGED" }]);
  });

  test("ブランチごとの読み取りは、変化の有無にかかわらず、すぐには打ち直さない。後から出た PR は一覧で拾う", async () => {
    const { world, calls, clock, pulls } = setup();
    expect(await pulls.ofBranch("alice/demo", "new")).toEqual([]);
    world.all = [pull(5, { ref: "new" })];
    clock.now += 60_000;
    expect(await pulls.ofBranch("alice/demo", "new")).toMatchObject([{ state: "OPEN" }]);
    expect(calls.filter((call) => call.path.includes("head="))).toHaveLength(1);
  });

  test("一覧の1ページに入らない古い PR も、ブランチと番号で見つける", async () => {
    const { world, pulls } = setup();
    world.all = [...Array.from({ length: 100 }, (_, i) => pull(i + 10, { updated: "2026-02-01T00:00:00Z" })), pull(1, { state: "closed", merged: true })];
    expect(await pulls.ofBranch("alice/demo", "b1")).toMatchObject([{ state: "MERGED" }]);
    expect((await pulls.one("alice/demo", 1)).state).toBe("MERGED");
  });

  test("持ち主の fork のブランチは、持ち主の名前でも探す", async () => {
    const { calls, pulls } = setup();
    await pulls.ofBranch("upstream/demo", "fix");
    expect(calls.map((call) => call.path).filter((path) => path.includes("head="))).toEqual([
      "repos/upstream/demo/pulls?head=upstream:fix&state=all&per_page=100",
      "repos/upstream/demo/pulls?head=alice:fix&state=all&per_page=100",
    ]);
  });

  test("間に1ページを超える更新があったら、手元の古い内容を捨てて読み直す", async () => {
    const { world, clock, pulls } = setup();
    world.all = [pull(1)];
    expect((await pulls.one("alice/demo", 1)).state).toBe("OPEN");
    const later = Array.from({ length: 100 }, (_, i) => pull(i + 10, { updated: "2026-03-01T00:00:00Z" }));
    world.all = [...later, pull(1, { state: "closed", merged: true, updated: "2026-02-01T00:00:00Z" })];
    clock.now += 60_000;
    expect((await pulls.one("alice/demo", 1)).state).toBe("MERGED");
  });

  test("読み直しに失敗したら、前の内容で答えず、続けても打ち直さない", async () => {
    const { world, calls, clock, command, pulls } = setup();
    world.all = [pull(1)];
    await pulls.one("alice/demo", 1);
    world.down = true;
    clock.now += 60_000;
    const url = pull(1).html_url;
    expect(await checkPr(command, url, pulls)).toMatchObject({ state: "unknown" });
    expect(await checkPr(command, url, pulls)).toMatchObject({ state: "unknown" });
    expect(calls.map((call) => call.status)).toEqual([200, 502, 502]);
    world.down = false;
    clock.now += 60_000;
    expect(await checkPr(command, url, pulls)).toMatchObject({ state: "OPEN" });
  });

  test("1回だけの失敗は、打ち直して答える", async () => {
    const { world, clock, command } = setup();
    world.all = [pull(1)];
    let fail = false;
    const flaky = new Pulls(async (cmd) => (fail ? ((fail = false), { code: 1, stdout: "", stderr: "HTTP 502" }) : command(cmd)), () => clock.now);
    fail = true;
    expect((await flaky.one("alice/demo", 1)).state).toBe("OPEN");
  });

  for (const [name, set] of [
    ["上限を超えたら", { limited: true }],
    ["残りが少なくなったら", { remaining: 999 }],
  ] as const) {
    test(`${name}、戻る時刻まで打たず、読めていた分は答え、読んでいない分は後回しにする`, async () => {
      const { world, calls, clock, pulls } = setup();
      world.all = [pull(1)];
      await pulls.one("alice/demo", 1);
      Object.assign(world, set);
      clock.now += 60_000;
      expect((await pulls.one("alice/demo", 1)).state).toBe("OPEN");
      const sent = calls.length;
      for (let i = 0; i < 20; i++) {
        clock.now += 30_000;
        expect((await pulls.one("alice/demo", 1)).state).toBe("OPEN");
        await expect(pulls.one("alice/other", 1)).rejects.toThrow(Deferred);
      }
      expect(calls).toHaveLength(sent);
      Object.assign(world, { limited: false, remaining: 5000 });
      clock.now = RESET * 1000;
      await pulls.one("alice/demo", 1);
      expect(calls).toHaveLength(sent + 1);
    });
  }
});
