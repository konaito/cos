import { afterAll, describe, expect, test } from "bun:test";
import type { query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentPolicy, runTurn } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { floorOf } from "../src/server/floor.ts";
import type { EventBody } from "../src/shared/protocol.ts";
import { letter } from "../src/server/mail.ts";

const root = mkdtempSync(join(tmpdir(), "cos-turn-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const config: Config = { ...loadConfig({ home: root, space: join(root, "space"), settingsFile: join(root, "config.json"), agentsRoot: join(import.meta.dir, "..") }), camHome: undefined, tracker: undefined, bashGuard: undefined };

const init = { type: "system", subtype: "init", session_id: "s-1", model: "m", agents: [], apiKeySource: "none", mcp_servers: [] };
const delta = { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: "途中の文" } } };
const hang = () => new Promise<never>(() => {});

async function run(script: (abort: AbortSignal) => AsyncGenerator<object>, signal = new AbortController().signal) {
  const events: EventBody[] = [];
  const ask = (({ options }: { options: { abortController: AbortController } }) => script(options.abortController.signal) as AsyncGenerator<SDKMessage>) as unknown as typeof query;
  const result = await runTurn(config, { bot: "cos", policy: currentPolicy(config), letters: [letter("頼む")], signal, onEvent: (event) => events.push(event) }, { ask, graceMs: 20 });
  return { result, events, texts: events.flatMap((event) => (event.kind === "text" ? [event.text] : [])) };
}

describe("Claude Code の流れの終わり方", () => {
  test("プロセスが異常終了したら、理由を持つエラーになり、流れかけの文は残る", async () => {
    const { result, texts } = await run(async function* () {
      yield init;
      yield delta;
      throw new Error("Claude Code process terminated by signal SIGKILL");
    });
    expect(result.status).toBe("error");
    expect(result.detail).toContain("SIGKILL");
    expect(result.text).toBe("途中の文");
    expect(texts).toEqual(["途中の文"]);
  });

  test.each(["Claude Code process exited with code 1", "Claude Code process terminated by signal SIGKILL", "Failed to spawn Claude Code process: ENOENT"])("例外の文（%s）と、stderr の末尾を持つエラーになる", async (message) => {
    const { processes } = floorOf(config);
    const spawn = processes.spawn;
    // プロセスは立てず、stderr だけを流す。
    processes.spawn = (_options, onStderr) => {
      onStderr(`${"x".repeat(3000)}stderr の最後の行\n`);
      return {} as ReturnType<typeof spawn>;
    };
    const ask = (({ options }: { options: { spawnClaudeCodeProcess: (spawning: object) => unknown } }) =>
      (async function* () {
        options.spawnClaudeCodeProcess({});
        throw new Error(message);
      })()) as unknown as typeof query;
    try {
      const result = await runTurn(config, { bot: "cos", policy: currentPolicy(config), letters: [letter("頼む")], signal: new AbortController().signal, onEvent: () => {} }, { ask });
      expect(result.status).toBe("error");
      expect(result.detail).toContain(message);
      expect(result.detail).toContain("stderr の最後の行");
      expect(result.detail!.length).toBeLessThan(3000);
    } finally {
      processes.spawn = spawn;
    }
  });

  test("result の無いまま流れが閉じたら、エラーになる", async () => {
    const { result } = await run(async function* () {
      yield init;
    });
    expect(result.status).toBe("error");
    expect(result.detail).toContain("結果が届かないまま終わった");
    expect(result.unread.length).toBe(1);
  });

  test("エラーの result の後に SDK が投げても、result の中身を残す", async () => {
    const { result } = await run(async function* () {
      yield init;
      yield { type: "result", subtype: "error_max_turns", is_error: true, errors: [], num_turns: 40 };
      throw new Error("Claude Code returned an error result: Reached maximum number of turns");
    });
    expect(result.status).toBe("max_turns");
  });

  test.each([
    ["timeout", "timeout"],
    ["aborted", "aborted"],
  ] as const)("止めても流れが閉じないときは、見切って %s で終える", async (reason, status) => {
    const outer = new AbortController();
    const { result, texts } = await run(async function* () {
      yield init;
      yield delta;
      setTimeout(() => outer.abort(reason), 5);
      await hang();
    }, outer.signal);
    expect(result.status).toBe(status);
    expect(texts).toEqual(["途中の文"]);
  });

  test.each([
    ["aborted_streaming", "aborted"],
    ["aborted_streaming", "timeout"],
    ["aborted_tools", "aborted"],
    ["aborted_tools", "timeout"],
  ] as const)("止めた後に %s の result が届いたら、止めた理由の %s で終える", async (terminal_reason, reason) => {
    const outer = new AbortController();
    const { result } = await run(async function* () {
      yield init;
      outer.abort(reason);
      yield { type: "result", subtype: "error_during_execution", is_error: true, errors: [], num_turns: 1, terminal_reason };
    }, outer.signal);
    expect(result.status).toBe(reason);
    expect(result.detail).not.toContain("error_during_execution");
  });

  test("こちらから止める合図の後に流れが閉じなくても、終わる", async () => {
    const { result } = await run(async function* () {
      yield init;
      yield { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1 } };
      await hang();
    });
    expect(result.status).toBe("usage_limit");
  });
});
