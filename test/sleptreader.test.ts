import { describe, expect, test } from "bun:test";
import { sleptReader } from "../src/server/awake.ts";

const MONOTONIC = 4;
// 寝ている間も進む時計は 5_000 だけ先にある。gaps は、読むたびに次の読みまで待たされる時間。
function clocks(...gaps: number[]) {
  let now = 1_000;
  return (id: number) => {
    const value = id === MONOTONIC ? now + 5_000 : now;
    now += gaps.shift() ?? 0;
    return value;
  };
}

describe("2つの時計の差を読む", () => {
  test("続けて読めた回は、差を返す", () => {
    expect(sleptReader(clocks())()).toBe(5_000);
  });

  test("読みの間で待たされた回は、捨てて読み直す", () => {
    expect(sleptReader(clocks(200, 0, 0, 0, 300))()).toBe(5_000);
  });

  test("何度読み直しても待たされるなら、この回は読めないとする", () => {
    expect(sleptReader(clocks(...Array<number>(30).fill(200)))()).toBeUndefined();
  });

  test("時計が 0 を返すなら、読めないとする", () => {
    expect(sleptReader(() => 0)()).toBeUndefined();
  });
});
