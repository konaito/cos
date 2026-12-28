// API 鍵が残ると従量課金に切り替わり、親セッションの変数が残ると別のセッションとして振る舞う。
const INHERITED_CLAUDE_VARS =
  /^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_PLUGIN_)|^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_CONFIG_DIR|CLAUDE_ENV_FILE)$/;
// cam を通さないときに、claude のログイン先を決める変数。cam を通すときは cam が付け直す。
const LOGIN_VARS = new Set(["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN"]);

export function scrubEnv(source: Record<string, string | undefined>, keepLogin = false): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (INHERITED_CLAUDE_VARS.test(key) && !(keepLogin && LOGIN_VARS.has(key))) continue;
    env[key] = value;
  }
  return env;
}

export function sessionEnv(source: Record<string, string | undefined>, botModel?: string, keepLogin = false): Record<string, string> {
  return {
    ...scrubEnv(source, keepLogin),
    CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
    CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "2",
    ...(botModel ? { CLAUDE_CODE_SUBAGENT_MODEL: botModel } : {}),
  };
}
