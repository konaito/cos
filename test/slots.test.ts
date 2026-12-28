import { expect, test } from "bun:test";
import { Slots } from "../src/server/slots.ts";

const tick = () => Bun.sleep(0);

test("上限より多く頼んでも、上限を超えずに全部が終わる", async () => {
  const slots = new Slots(3);
  let now = 0;
  let most = 0;
  const done: number[] = [];
  await Promise.all(Array.from({ length: 12 }, (_, i) => slots.use(`b${i}`, {}, async () => {
    most = Math.max(most, ++now);
    await Bun.sleep(2);
    now--;
    done.push(i);
  })));
  expect(most).toBe(3);
  expect(done).toEqual(Array.from({ length: 12 }, (_, i) => i));
  expect(slots.state).toEqual({ limit: 3, running: 0, waiting: 0 });
});

test("別プロセスの bot が落ちても空きが戻り、待っていた分が動く", async () => {
  const slots = new Slots(2);
  const bot = (script: string) => async () => {
    const code = await Bun.spawn(["sh", "-c", script]).exited;
    if (code !== 0) throw new Error(`終了コード ${code}`);
    return code;
  };
  const results = await Promise.allSettled([slots.use("a", {}, bot("kill -9 $$")), slots.use("b", {}, bot("exit 3")), slots.use("c", {}, bot("exit 0")), slots.use("d", {}, bot("exit 0"))]);
  expect(results.map(({ status }) => status)).toEqual(["rejected", "rejected", "fulfilled", "fulfilled"]);
  expect(slots.state.running).toBe(0);
});

test("マネージャーだけで埋まらず、その下のワーカーが必ず動ける", async () => {
  const slots = new Slots(2);
  const finished: string[] = [];
  const manage = (name: string) => slots.use(name, { leads: true }, async () => {
    await slots.use(`${name}-worker`, {}, tick);
    finished.push(name);
  });
  await Promise.all(["m1", "m2", "m3"].map(manage));
  expect(finished).toEqual(["m1", "m2", "m3"]);
});

test("待っている間に止めると列から抜け、後ろの順番を塞がない", async () => {
  const slots = new Slots(2);
  await Promise.all([slots.take("a"), slots.take("b")]);
  const stop = new AbortController();
  const waiting = slots.take("c", { signal: stop.signal });
  const next = slots.take("d");
  expect(slots.state).toEqual({ limit: 2, running: 2, waiting: 2 });
  stop.abort(new Error("止めた"));
  expect(waiting).rejects.toThrow("止めた");
  slots.free("a");
  slots.free("a");
  await next;
  expect(slots.state).toEqual({ limit: 2, running: 2, waiting: 0 });
});

test("2より小さい上限では作らない", () => {
  for (const limit of [1, 0, 2.5, Number.NaN]) expect(() => new Slots(limit)).toThrow();
});
