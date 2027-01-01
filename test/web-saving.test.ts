import { expect, test } from "bun:test";
import { lastSaveOnly } from "../src/web/lib/useSaving.ts";

function setup() {
  const got: unknown[] = [];
  const inTurn = lastSaveOnly();
  const save = () => {
    const sent = Promise.withResolvers<string>();
    const done = inTurn(() => sent.promise, (data) => got.push(data), (reason) => got.push(reason));
    return { ...sent, done };
  };
  return { save, got };
}

test("後の保存を送った後に届いた、前の保存の返事は使わない", async () => {
  const { save, got } = setup();
  const older = save();
  const newer = save();
  older.resolve("前の値");
  await older.done;
  expect(got).toEqual([]);
  newer.resolve("後の値");
  await newer.done;
  expect(got).toEqual(["後の値"]);
});

test("失敗は、最後の保存の分だけを渡す", async () => {
  const { save, got } = setup();
  const older = save();
  const newer = save();
  const failure = new Error("保存できない");
  older.reject(new Error("前の失敗"));
  newer.reject(failure);
  await Promise.all([older.done, newer.done]);
  expect(got).toEqual([failure]);
});
