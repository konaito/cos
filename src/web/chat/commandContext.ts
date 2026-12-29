import { createContext } from "react";
import type { Commands } from "../model/commands.ts";

export type CommandActions = {
  run: (textSeq: number, offset: number, code: string) => Promise<void>;
  stop: (commandId: string) => Promise<void>;
  clear: (commandId: string) => Promise<void>;
};

export type CommandsValue = CommandActions & { commands: Commands };

export const CommandsContext = createContext<CommandsValue | undefined>(undefined);
// いま描いている本文の、出来事の番号。書きかけの本文には無い。
export const TextSeqContext = createContext<number | undefined>(undefined);
