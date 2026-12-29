import type { SyntaxHighlighterProps } from "@assistant-ui/react-markdown";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, CopyIcon, PlayIcon, SquareIcon, Trash2Icon, XIcon } from "lucide-react";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { cn } from "@/lib/utils";
import { blockedReason, revealHidden } from "../../shared/shellblocks.ts";
import { formatDuration } from "../lib/format.ts";
import { commandKey, overwriteReturns, type CommandState } from "../model/commands.ts";
import { CommandsContext, TextSeqContext } from "./commandContext.ts";

const STATUS_TEXT = { running: "実行中", done: "成功", failed: "失敗", stopped: "停止", lost: "結果不明" } as const;

// 会話のシェルのコードブロック。左に再生ボタンがあり、出力は下に続けて出す。
export function ShellBlock({ node, language, code }: SyntaxHighlighterProps) {
  const context = useContext(CommandsContext);
  const textSeq = useContext(TextSeqContext);
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  const [starting, setStarting] = useState(false);
  // 画面に出すのは、改行で終わる物から最後の改行を除いた中身で、サーバーが控えから読む物と同じ。
  const source = code.replace(/\n$/, "");
  const blocked = blockedReason(source);
  const offset = node?.position?.start.offset;
  const command = textSeq === undefined || offset === undefined ? undefined : context?.commands[commandKey(textSeq, offset)];
  const running = command?.status === "running";
  const runnable = context !== undefined && !blocked;

  const run = async () => {
    if (textSeq === undefined || offset === undefined) return;
    setStarting(true);
    await context?.run(textSeq, offset, source);
    setStarting(false);
  };

  return (
    // relative が無いと、ボタンの読み上げ用の文字（absolute）が外へ抜けて、会話欄の下に空白が出る。
    <div data-part="shell-block" data-command-status={command?.status ?? "none"} data-blocked={blocked?.reason} className="relative mt-3 min-w-0 first:mt-0">
      <div className="border-border/50 bg-muted/50 flex items-center justify-between rounded-t-xl border border-b-0 px-3.5 py-1.5 text-xs">
        <span className="text-muted-foreground font-medium lowercase">{language}</span>
        <TooltipIconButton tooltip="コピー" onClick={() => !isCopied && copyToClipboard(code)}>
          {isCopied ? <CheckIcon /> : <CopyIcon />}
        </TooltipIconButton>
      </div>
      <div className={cn("border-border/50 bg-muted/30 flex min-w-0 border", command && !command.cleared ? "" : "rounded-b-xl")}>
        {runnable && (
          <div className="border-border/50 flex w-11 shrink-0 flex-col items-center gap-1.5 border-r py-2.5">
            {running ? (
              <TooltipIconButton tooltip="停止" variant="default" className="size-7 rounded-full" data-testid="stop-command" onClick={() => void context.stop(command.commandId)}>
                <SquareIcon className="size-3 fill-current" />
              </TooltipIconButton>
            ) : (
              <TooltipIconButton tooltip={command ? "もう一度実行" : "このコマンドを実行"} variant="outline" className="size-7 rounded-full" data-testid="run-command" disabled={textSeq === undefined || starting} onClick={() => void run()}>
                <PlayIcon className="size-3.5 translate-x-px fill-current" />
              </TooltipIconButton>
            )}
            {command && <StatusMark command={command} />}
          </div>
        )}
        {/* 動かすコマンドは、横に隠さず折り返して全部見せる。 */}
        {/* 右から左の文字（ヘブライ、アラビアなど）で並びが入れ替わらないように、打たれる順のまま左から出す。 */}
        <pre data-part="shell-code" dir="ltr" style={{ unicodeBidi: "bidi-override" }} className="min-w-0 flex-1 p-3.5 font-mono text-[13px] leading-relaxed break-all whitespace-pre-wrap">
          <code>{revealHidden(source).text}</code>
        </pre>
      </div>
      {blocked && blocked.reason !== "placeholder" && blocked.reason !== "empty" && (
        <p data-part="shell-blocked" className={cn("mt-1 text-xs", blocked.reason === "hidden" ? "text-destructive" : "text-muted-foreground")}>
          {blocked.message}
        </p>
      )}
      {command && !command.cleared && <OutputCell key={command.commandId} command={command} onClear={() => void context?.clear(command.commandId)} />}
    </div>
  );
}

function StatusMark({ command }: { command: CommandState }) {
  const label = STATUS_TEXT[command.status];
  if (command.status === "running") return <span role="status" aria-label={label} className="border-muted-foreground/40 border-t-foreground size-3.5 animate-spin rounded-full border-2 motion-reduce:animate-none" />;
  return command.status === "done" ? <CheckIcon aria-label={label} className="size-4 text-emerald-600 dark:text-emerald-400" /> : <XIcon aria-label={label} className="text-destructive size-4" />;
}

function useElapsed(command: CommandState): string {
  const [now, setNow] = useState(() => Date.now());
  const running = command.status === "running";
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  const ms = running ? Math.max(0, now - Date.parse(command.startedAt)) : (command.durationMs ?? 0);
  return ms < 10_000 && !running ? `${(ms / 1000).toFixed(1)}秒` : formatDuration(ms);
}

function OutputCell({ command, onClear }: { command: CommandState; onClear: () => void }) {
  const [open, setOpen] = useState(true);
  const elapsed = useElapsed(command);
  const box = useRef<HTMLPreElement>(null);
  // 下端を見ている間だけ、流れてくる出力を追う。
  const follow = useRef(true);
  const output = overwriteReturns(command.output);
  useLayoutEffect(() => {
    if (follow.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [output, command.tail, open]);
  const running = command.status === "running";
  const facts = [STATUS_TEXT[command.status], command.exitCode === undefined ? undefined : `終了コード ${command.exitCode}`, command.status === "lost" ? undefined : elapsed, command.reason].filter(Boolean);

  return (
    <div data-part="command-output" className="border-border/50 relative min-w-0 rounded-b-xl border border-t-0">
      <div className="flex items-center gap-1 px-2 py-1 text-xs">
        <TooltipIconButton tooltip={open ? "出力をたたむ" : "出力を開く"} aria-expanded={open} data-testid="toggle-output" onClick={() => setOpen(!open)}>
          {open ? <ChevronDownIcon /> : <ChevronRightIcon />}
        </TooltipIconButton>
        <span data-part="command-facts" className={cn("min-w-0 flex-1 break-words", command.status === "failed" ? "text-destructive" : "text-muted-foreground")}>
          {facts.join(" · ")}
        </span>
        {!running && (
          <TooltipIconButton tooltip="出力を消す" data-testid="clear-output" onClick={onClear}>
            <Trash2Icon />
          </TooltipIconButton>
        )}
      </div>
      {open && (output !== "" || command.tail || !running) && (
        <pre
          ref={box}
          tabIndex={0}
          aria-label="出力"
          onScroll={(event) => {
            const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
            follow.current = scrollHeight - scrollTop - clientHeight < 8;
          }}
          className="border-border/50 focus-visible:ring-ring/50 relative max-h-72 overflow-auto border-t px-3.5 py-2.5 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap outline-none focus-visible:ring-1 focus-visible:ring-inset"
        >
          {output === "" && !command.tail ? <span className="text-muted-foreground">（出力なし）</span> : output}
          {command.tail !== undefined && `\n\n…（${command.omitted ?? 0}字を省いた）…\n\n${overwriteReturns(command.tail)}`}
        </pre>
      )}
    </div>
  );
}
