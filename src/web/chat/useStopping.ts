import { useCallback } from "react";
import { api } from "../lib/api.ts";
import { withReason } from "../../shared/reason.ts";
import { reasonText } from "../lib/format.ts";
import { useLatest } from "../lib/useLatest.ts";
import type { ChatScreen } from "./useChatScreen.ts";

type Stopping = { stopReply: () => Promise<void>; stopAll: () => Promise<boolean>; stopJob: (jobId: string) => Promise<boolean> };

export function useStopping(onActivity: () => void, { conversationId, showProblem }: ChatScreen): Stopping {
  const latestActivity = useLatest(onActivity);
  const stop = useCallback(
    async (request: (conversationId: string) => Promise<boolean>, alreadyOver: string): Promise<boolean> => {
      if (conversationId.current === undefined) return false;
      try {
        const stopped = await request(conversationId.current);
        showProblem(stopped ? undefined : alreadyOver);
        return stopped;
      } catch (reason) {
        showProblem(withReason("停止できませんでした", reasonText(reason)));
        return false;
      } finally {
        latestActivity.current();
      }
    },
    [conversationId, showProblem, latestActivity],
  );
  const stopReply = useCallback(async () => {
    await stop((target) => api.stop(target, "reply"), "この返事はすでに終わっています");
  }, [stop]);
  const stopAll = useCallback(() => stop((target) => api.stop(target, "all"), "すでに全部終わっています"), [stop]);
  const stopJob = useCallback((jobId: string) => stop((target) => api.stopJob(target, jobId), "このbotの仕事はすでに終わっています"), [stop]);
  return { stopReply, stopAll, stopJob };
}
