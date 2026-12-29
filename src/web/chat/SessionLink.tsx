import { CheckIcon, TerminalIcon } from "lucide-react";
import { createContext, useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import type { ConversationSessions, SessionLink } from "../../shared/protocol.ts";
import { Notice } from "../components/Notice.tsx";
import { useCopyToClipboard } from "../hooks/use-copy-to-clipboard.ts";
import { api } from "../lib/api.ts";

export const JobSessionsContext = createContext<ConversationSessions["jobs"]>({});

// progress が変わるたびに読み直す。返事か bot が終わると、リンクが増えるか、状態が変わる。
export function useSessions(id: string | undefined, progress: string): { sessions: ConversationSessions | undefined; reload: () => void } {
  const [sessions, setSessions] = useState<ConversationSessions>();
  const [round, setRound] = useState(0);
  const reload = useCallback(() => setRound((value) => value + 1), []);
  useEffect(() => {
    if (id === undefined) return;
    const abort = new AbortController();
    // 読めなかったときは前の状態のままにする。送るときに、サーバーがもう一度確かめる。
    api.sessions(id, abort.signal).then(setSessions, () => undefined);
    return () => abort.abort();
  }, [id, progress, round]);
  return { sessions, reload };
}

export function CopyResumeCommand({ link, target }: { link: SessionLink | undefined; target: string }) {
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  if (link?.state !== "present") return null;
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      className="text-muted-foreground @max-[31rem]:px-0.5"
      title={link.command}
      data-testid="copy-resume"
      data-resume-target={target}
      data-session-id={link.sessionId}
      data-copied={isCopied}
      onClick={() => copyToClipboard(link.command)}
    >
      {isCopied ? <CheckIcon aria-hidden /> : <TerminalIcon aria-hidden className="@max-[31rem]:hidden" />}
      <span aria-live="polite">{isCopied ? "コピーしました" : "ターミナルで続けるコマンドをコピー"}</span>
    </Button>
  );
}

type SessionNoticeProps = { link: SessionLink | undefined; onStartNew: () => void; onReload: () => void };

export function SessionNotice({ link, onStartNew, onReload }: SessionNoticeProps) {
  if (link?.state !== "missing" && link?.state !== "unreadable") return null;
  const missing = link.state === "missing";
  return (
    <Notice
      tone={missing ? "error" : "warning"}
      role="alert"
      data-part="session-notice"
      data-session-state={link.state}
      data-session-id={link.sessionId}
      title={missing ? "Claude Codeの記録が見つからないため、この会話は続けられません" : "Claude Codeの記録を読み込めません"}
    >
      <p>{missing ? "これまでの画面の記録は残っています。続きは新しい会話で頼んでください。" : `${link.reason}。読み込めるようになると、この会話を続けられます。`}</p>
      <p className="font-mono text-xs break-all">{link.sessionId}</p>
      <Button type="button" variant="outline" size="sm" className="text-foreground self-start" data-testid={missing ? "start-new" : "reload-session"} onClick={missing ? onStartNew : onReload}>
        {missing ? "新しい会話を始める" : "読み直す"}
      </Button>
    </Notice>
  );
}
