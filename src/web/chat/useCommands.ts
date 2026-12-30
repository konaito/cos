import { useMemo } from "react";
import { api } from "../lib/api.ts";
import { withReason } from "../../shared/reason.ts";
import { reasonText } from "../lib/format.ts";
import type { Commands } from "../model/commands.ts";
import type { CommandsValue } from "./commandContext.ts";
import type { ChatScreen } from "./useChatScreen.ts";

export function useCommands(commands: Commands, { conversationId, showProblem }: ChatScreen): CommandsValue {
  const actions = useMemo(() => {
    const attempt = async (failure: string, work: (conversation: string) => Promise<unknown>) => {
      if (conversationId.current === undefined) return;
      try {
        await work(conversationId.current);
        showProblem(undefined);
      } catch (reason) {
        showProblem(withReason(failure, reasonText(reason)));
      }
    };
    return {
      run: (textSeq: number, offset: number, code: string) => attempt("実行できませんでした", (id) => api.runCommand(id, { textSeq, offset, code })),
      stop: (commandId: string) => attempt("停止できませんでした", (id) => api.stopCommand(id, commandId)),
      clear: (commandId: string) => attempt("消せませんでした", (id) => api.clearCommand(id, commandId)),
    };
  }, [conversationId, showProblem]);
  return useMemo(() => ({ ...actions, commands }), [actions, commands]);
}
