// cam（Claude Code）のほかのプロバイダーが実装する形。番の進め方と柵は drive.ts と gate.ts が持ち、
// プロバイダーは起動、継続、追加の指示、中断、CoS の画面の形への変換だけを持つ。
import type { EventBody, ModelOption, ProviderTrouble, RunUsage } from "../../shared/protocol.ts";
import type { TurnRequest } from "../claude.ts";
import type { Config } from "../config.ts";
import type { Letter } from "../mail.ts";

// 誰を動かすか。fenced と research は役に合わせて道具を絞る相手、open は絞らない bot。
export type Target = "entrance" | "research" | "fenced" | "open";

// プロバイダーの道具の呼び出し。cwd は、その操作が実際に動く場所。
export type ToolCall = { name: string; input: unknown; cwd?: string };
// 柵に掛ける形。tool は Claude Code の道具の名前で、input もその道具の形にする。
export type ClaudeCall = { tool: string; input: Record<string, unknown>; cwd?: string };
// 道具の名前ごとの読み替え。1回の呼び出しが複数の操作なら、全部を返す。読めなければ undefined。
export type Translation = Record<string, (call: ToolCall) => ClaudeCall[] | undefined>;
// rewritten は、柵が入力を差し替えたこと。実行するのは calls の input で、元の入力ではない。
export type Ruling = { allow: true; calls: ClaudeCall[]; rewritten?: true } | { allow: false; reason: string };

export type DeskReply = { text: string; isError: boolean };
// CoS とマネージャーに渡す、bot を扱う道具。name は mcp__cos__start_bot の形。
export type DeskTool = {
  name: string;
  description: string;
  inputSchema: object;
  accepts: (input: unknown) => boolean;
  call: (input: unknown) => Promise<DeskReply>;
};

export type PromptEnd = { status: "done" | "error" | "interrupted"; detail?: string; usage?: RunUsage; trouble?: ProviderTrouble };

// 1回の起動。
export type Conversation = {
  // 続きを頼むときに resume に渡る値。
  sessionId: string;
  model?: string;
  // 文を渡し、その番が終わるまで待つ。
  prompt: (letters: Letter[]) => Promise<PromptEnd>;
  // 動いている番に文を足す。足せなければ false を返すか、この項目を持たない。その文は次の prompt で渡る。
  steer?: (letters: Letter[]) => Promise<boolean>;
  interrupt: () => void | Promise<void>;
  // プロセスと、その子孫を残さない。
  close: () => void | Promise<void>;
};

export type Context = {
  request: TurnRequest;
  // このプロバイダーの前の sessionId。無ければ新しい会話を始める。
  resume?: string;
  // 定義の本文、共通の決まり、記憶。
  instructions: string;
  desk: DeskTool[];
  // 柵を通してから、desk の道具を動かす。
  callDesk: (name: string, input: unknown) => Promise<DeskReply>;
  // 道具を動かす前に必ず聞く。聞かずに動く道具があるプロバイダーは、その相手を refuses で断る。
  judge: (call: ToolCall) => Promise<Ruling>;
  // 空でなければ、シェルのコマンドを CLAUDE_CODE_SHELL_PREFIX の台本に渡して動かす（Bash の包み）。
  shellEnv: Record<string, string>;
  // tool_call と tool_result の name と input は、Claude Code の形にする。
  emit: (event: EventBody) => void;
};

export type Listing = { models: ModelOption[]; defaultModel?: string };

export type Runtime = {
  // この相手を動かせない理由。柵が同じ強さで掛かると確かめた相手だけ undefined を返す。
  refuses: (target: Target) => string | undefined;
  // 画面で選んでいる間、常に出す注意。
  note?: string;
  // 文を送らずに取る。取れない理由が分かれば TroubleError を投げる。
  list: (config: Config) => Promise<Listing>;
  tools: Translation;
  // 柵が差し替えた入力で道具を動かせるか。false のときに差し替えが要る操作は断る。
  canRewrite: boolean;
  // 起こすプロセスは place.ts の spawnProvider で起こす。
  open: (config: Config, context: Context) => Promise<Conversation>;
};

export type Runtimes = Partial<Record<string, Runtime>>;

export class TroubleError extends Error {
  constructor(readonly trouble: ProviderTrouble) {
    super(trouble.message);
  }
}
