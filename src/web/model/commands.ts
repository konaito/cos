import type { CommandStatus, StreamEvent } from "../../shared/protocol.ts";

// 画面に出す、1つのコードブロックの最後の実行。
export type CommandState = {
  commandId: string;
  status: "running" | CommandStatus;
  startedAt: string;
  output: string;
  exitCode?: number;
  reason?: string;
  durationMs?: number;
  omitted?: number;
  tail?: string;
  cleared?: true;
};

// 鍵は、本文の出来事の番号と、本文の中のブロックの位置。
export type Commands = Readonly<Record<string, CommandState>>;
export const commandKey = (textSeq: number, offset: number) => `${textSeq}:${offset}`;

type CommandEvent = Extract<StreamEvent, { kind: `command_${string}` }>;

export function applyCommand(commands: Commands, event: CommandEvent & { at: string }): Commands {
  if (event.kind === "command_started") {
    return { ...commands, [commandKey(event.textSeq, event.offset)]: { commandId: event.commandId, status: "running", startedAt: event.at, output: "" } };
  }
  // 動かし直した後に届いた、前の実行の出来事は捨てる。
  const found = Object.entries(commands).find(([, command]) => command.commandId === event.commandId);
  if (!found) return commands;
  const [key, command] = found;
  if (event.kind === "command_output") return { ...commands, [key]: { ...command, output: command.output + event.chunk } };
  if (event.kind === "command_cleared") return { ...commands, [key]: { ...command, output: "", tail: undefined, cleared: true } };
  const { status, exitCode, reason, durationMs, omitted, tail } = event;
  return { ...commands, [key]: { ...command, status, exitCode, reason, durationMs, omitted, tail } };
}

// ターミナルと同じく、行の中の CR は、その行を書き直す。
export const overwriteReturns = (output: string) =>
  output
    .split("\n")
    .map((line) => line.replace(/\r$/, "").split("\r").at(-1)!)
    .join("\n");
