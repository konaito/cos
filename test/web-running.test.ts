import { describe, expect, test } from "bun:test";
import type { RunningJob } from "../src/shared/protocol.ts";
import { countRunning, runningJobsIn, stillCollapsed, withId, withoutId } from "../src/web/lib/running.ts";

const job = (conversationId: string, jobId: string): RunningJob => ({ conversationId, jobId, description: "", startedAt: "2026-12-28T09:00:00.000Z" });
const bot = (...runningJobs: RunningJob[]) => ({ runningJobs });
const conversation = (id: string, running = true) => ({ id, running });

describe("会話ごとの、動いている bot の数", () => {
  const a = [conversation("a")];

  test("bot を呼んでいない会話は0", () => {
    expect(countRunning("a", a, [bot()])).toBe(0);
  });

  test("1体", () => {
    expect(countRunning("a", a, [bot(job("a", "1")), bot()])).toBe(1);
  });

  test("同じ bot が2体動いていれば2", () => {
    expect(countRunning("a", a, [bot(job("a", "1"), job("a", "2"))])).toBe(2);
  });

  test("bot の下で動く bot も1体と数える", () => {
    expect(countRunning("a", a, [bot(job("a", "manager")), bot(job("a", "worker-1")), bot(job("a", "worker-2"))])).toBe(3);
  });

  test("別の会話を混ぜない", () => {
    const both = [conversation("a"), conversation("b")];
    const bots = [bot(job("a", "1"), job("b", "1")), bot(job("b", "2"))];
    expect(countRunning("a", both, bots)).toBe(1);
    expect(countRunning("b", both, bots)).toBe(2);
  });

  test("終わったら減る", () => {
    expect(countRunning("a", a, [bot(job("a", "1")), bot(job("a", "2"))])).toBe(2);
    expect(countRunning("a", a, [bot(), bot(job("a", "2"))])).toBe(1);
    expect(countRunning("a", [conversation("a", false)], [bot(), bot()])).toBe(0);
  });

  test("bot の一覧だけが古く、終わった会話の仕事が残っていても数えない", () => {
    expect(countRunning("a", [conversation("a", false)], [bot(job("a", "1"))])).toBe(0);
  });

  test("会話の一覧だけが古く、動き始めた会話がまだ無いときは数えない", () => {
    expect(countRunning("new", a, [bot(job("new", "1"))])).toBe(0);
  });

  test("どちらかがまだ届いていないときは0", () => {
    expect(countRunning("a", undefined, [bot(job("a", "1"))])).toBe(0);
    expect(countRunning("a", a, undefined)).toBe(0);
  });

  test("同じ name の定義が重なって同じ仕事が2回届いても1体と数える", () => {
    expect(countRunning("a", a, [bot(job("a", "1")), bot(job("a", "1"))])).toBe(1);
  });
});

describe("開いている会話で動いている仕事", () => {
  const both = [conversation("a"), conversation("b")];

  test("開いている会話の仕事だけになる", () => {
    const shared = bot(job("b", "1"), job("a", "2"), job("a", "3"));
    expect(runningJobsIn("a", both, shared).map((item) => item.jobId)).toEqual(["2", "3"]);
  });

  test("同じ bot が別の会話で動いていても、開いている会話では待機中になる", () => {
    expect(runningJobsIn("a", both, bot(job("b", "1")))).toEqual([]);
  });

  test("会話を開いていないときは待機中になる", () => {
    const busy = bot(job("a", "1"), job("b", "1"));
    expect(runningJobsIn(undefined, both, busy)).toEqual([]);
    expect(countRunning(undefined, both, [busy])).toBe(0);
  });
});

describe("畳んだ右のバー", () => {
  const both = [
    { id: "a", running: true },
    { id: "b", running: true },
  ];
  const collapsed: ReadonlySet<string> = new Set(["a"]);

  test("bot が動いている間は、増えても畳んだまま", () => {
    expect(stillCollapsed(collapsed, both, [bot(job("a", "1"))])).toBe(collapsed);
    expect(stillCollapsed(collapsed, both, [bot(job("a", "1"), job("a", "2"))])).toBe(collapsed);
  });

  test("その会話の bot が 0 になったら忘れる", () => {
    expect([...stillCollapsed(collapsed, both, [bot(job("b", "3"))])]).toEqual([]);
    expect([...stillCollapsed(collapsed, [{ id: "a", running: false }], [bot(job("a", "1"))])]).toEqual([]);
  });
});

describe("会話の ID の控え", () => {
  const ids: ReadonlySet<string> = new Set(["a"]);

  test("足すと外すで中身が変わり、変わらなければ同じ集合を返す", () => {
    expect([...withId(ids, "b")]).toEqual(["a", "b"]);
    expect([...withoutId(ids, "a")]).toEqual([]);
    expect(withId(ids, "a")).toBe(ids);
    expect(withoutId(ids, "b")).toBe(ids);
  });
});
