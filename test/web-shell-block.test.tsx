import { describe, expect, test } from "bun:test";
import { applyEvents, EMPTY_TIMELINE } from "../src/web/model/timeline.ts";
import { commandKey, overwriteReturns } from "../src/web/model/commands.ts";
import type { StreamEvent } from "../src/shared/protocol.ts";

const at = "2026-12-29T00:00:00.000Z";
const events = (...bodies: object[]) => bodies.map((body, index) => ({ ...body, seq: index + 1, at }) as StreamEvent);

describe("コマンドの実行の状態", () => {
  const started = { kind: "command_started", commandId: "a", textSeq: 7, offset: 0, code: "ls" };

  test("出力をつなぎ、終わりを残し、読み直しても同じになる", () => {
    const { commands, items } = applyEvents(EMPTY_TIMELINE, events(started, { kind: "command_output", commandId: "a", chunk: "一" }, { kind: "command_output", commandId: "a", chunk: "二" }, { kind: "command_finished", commandId: "a", status: "failed", exitCode: 2, durationMs: 5 }));
    expect(commands[commandKey(7, 0)]).toMatchObject({ status: "failed", exitCode: 2, output: "一二", durationMs: 5 });
    expect(items).toEqual([]);
  });

  test("動かし直すと前の実行に置き換わり、遅れて届いた前の分は捨てる。消した出力は出さない", () => {
    const { commands } = applyEvents(EMPTY_TIMELINE, events(started, { ...started, commandId: "b" }, { kind: "command_output", commandId: "a", chunk: "古い" }, { kind: "command_output", commandId: "b", chunk: "新しい" }, { kind: "command_cleared", commandId: "b" }));
    expect(commands[commandKey(7, 0)]).toMatchObject({ commandId: "b", output: "", cleared: true });
  });

  test("行の中の CR は、その行を書き直す", () => {
    expect(overwriteReturns("10%\r50%\r100%\n次")).toBe("100%\n次");
  });
});
