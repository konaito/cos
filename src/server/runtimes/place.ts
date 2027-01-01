// プロバイダーの置き場、環境、プロセスの起こし方。
import type { SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { join } from "node:path";
import type { Config } from "../config.ts";
import { scrubEnv } from "../env.ts";
import type { Session } from "../execguard/judge.ts";
import { unguarded } from "../execguard/install.ts";
import { execGuardEnv } from "../execguard/wire.ts";
import { floorOf } from "../floor.ts";
import { providersDir } from "../guard.ts";
import { TroubleError } from "./types.ts";

// 利用者の設定、MCP、記憶を読ませないために、各プロバイダーの設定の置き場はここに向ける。bot は書けない。
export const providerHome = (config: Config, id: string) => join(providersDir(config.home), id);

// 鍵が残ると従量課金に切り替わる。ログイン先や設定の置き場を決める変数も、利用者の物を引き継がない。
const PROVIDER_VARS = /^(OPENAI_|AZURE_OPENAI_|CODEX_|GEMINI_|GOOGLE_|XAI_|GROK_|AGY_|ANTIGRAVITY_)/;

export function providerEnv(source: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(scrubEnv(source)).filter(([key]) => !PROVIDER_VARS.test(key)));
}

export function findCommand(name: string, env: Record<string, string | undefined> = process.env): string {
  const found = Bun.which(name, { PATH: unguarded(env).PATH });
  if (!found) throw new TroubleError({ kind: "missing", message: `${name} のコマンドが PATH にありません。入れてから送り直してください` });
  return found;
}

type Spawning = { command: string; args: string[]; cwd: string; env?: Record<string, string>; signal: AbortSignal };

// 実行の直前の確認役が bot を特定でき、サーバーが落ちた後の片付けにも入るように、claude と同じ控えを通す。
export function spawnProvider(config: Config, { command, args, cwd, env, signal }: Spawning, session: Session, onStderr: (text: string) => void): SpawnedProcess {
  return floorOf(config).processes.spawn({ command, args, cwd, env: execGuardEnv(config, { ...providerEnv(process.env), ...env }), signal }, onStderr, session);
}
