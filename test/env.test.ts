import { describe, expect, test } from "bun:test";
import { scrubEnv, sessionEnv } from "../src/server/env.ts";

describe("scrubEnv", () => {
  test("API 鍵と親セッションの変数を落とす", () => {
    const env = scrubEnv({
      PATH: "/usr/bin",
      HOME: "/Users/x",
      ANTHROPIC_API_KEY: "sk-ant-api",
      ANTHROPIC_BASE_URL: "http://example.invalid",
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat",
      CLAUDE_CONFIG_DIR: "/somewhere",
      CLAUDECODE: "1",
      CLAUDE_PLUGIN_ROOT: "/plugins",
      XAI_API_KEY: "xai",
    });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/Users/x", XAI_API_KEY: "xai" });
  });

  test("値の無い変数は入れない", () => {
    expect(scrubEnv({ A: undefined, B: "b" })).toEqual({ B: "b" });
  });
});

describe("sessionEnv", () => {
  test("組み込みの agent を消し、bot の終わりを待ち、階層を CoS の下の2段で止める", () => {
    const env = sessionEnv({ PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-ant-api" });
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS).toBe("1");
    expect(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
    expect(env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH).toBe("2");
    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBeUndefined();
  });

  test("cam を通さないときは、ログイン先の変数だけを残す", () => {
    const env = sessionEnv({ ANTHROPIC_API_KEY: "sk", CLAUDE_CODE_OAUTH_TOKEN: "t", CLAUDE_CONFIG_DIR: "/x", CLAUDECODE: "1" }, undefined, true);
    expect(env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: "t", CLAUDE_CONFIG_DIR: "/x" });
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.CLAUDECODE).toBeUndefined();
  });

  test("bot のモデルを指定したときだけ渡す", () => {
    expect(sessionEnv({}, "haiku").CLAUDE_CODE_SUBAGENT_MODEL).toBe("haiku");
  });
});
