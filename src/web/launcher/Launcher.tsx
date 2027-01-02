import { MessageSquareIcon, SearchIcon, SquarePenIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { cn } from "@/lib/utils";
import { THREAD_LIMIT } from "../../shared/launcher.ts";
import { api } from "../lib/api.ts";
import { formatWhen } from "../lib/format.ts";
import { useResource } from "../lib/useResource.ts";
import { close, HIDDEN_EVENT, open, reportHeight, SHOWN_EVENT } from "./bridge.ts";
import { actionOf, ARM_MS, moved, NEW_ROW, rowsFor, selectedRow, type Row } from "./model.ts";
import { useLaunch } from "./useLaunch.ts";
import { useSuggest } from "./useSuggest.ts";
import { useWarm } from "./useWarm.ts";

const titleOf = (row: Row) => (row.kind === "new" ? "新しい会話を開く" : row.thread.title);

function noteOf(row: Row, input: string): string {
  if (row.kind === "new") return input.trim();
  return [row.best ? "この続き" : "", row.thread.running ? "動いています" : formatWhen(row.thread.updatedAt)].filter(Boolean).join("・");
}

export function Launcher() {
  const conversations = useResource(api.conversations, 4000);
  const threads = (conversations.data ?? []).slice(0, THREAD_LIMIT);
  const [text, setText] = useState("");
  const [composing, setComposing] = useState(false);
  const [picked, setPicked] = useState<string>();
  const [armed, setArmed] = useState<string>();
  const [shown, setShown] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const reorderedAt = useRef(0);
  const pointer = useRef<string>(undefined);
  const { judged, asking } = useSuggest(text, composing);
  const warm = useWarm(text);
  const sentTo = useRef<string>(undefined);
  const { sending, failure, launch, clearFailure } = useLaunch(() => {
    if (sentTo.current === NEW_ROW) warm.keep();
    setText("");
    setPicked(undefined);
  });

  const rows = rowsFor(text, threads, judged, picked);
  const selected = selectedRow(rows, picked, armed);
  const target = rows.find((row) => row.id === selected)!;
  const top = rows[0]!.kind === "thread" ? rows[0]!.id : undefined;
  const order = rows.map((row) => row.id).join();

  // 描いた後から数える。隠れている間は描かれないので、数え始めない。
  useEffect(() => {
    setArmed(undefined);
    if (top === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => setArmed(top), ARM_MS);
    });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [top, shown]);

  useLayoutEffect(() => {
    reorderedAt.current = performance.now();
  }, [order]);
  // 並びが変わった直後は、ポインターの下の行が別の行になっている。
  const settled = () => performance.now() - reorderedAt.current >= ARM_MS;

  // 止まったポインターの下で行が動いても選ばないように、ポインターが動いたときだけ選ぶ。
  const pointed = (event: MouseEvent, id: string) => {
    const at = `${event.screenX},${event.screenY}`;
    if (pointer.current !== undefined && pointer.current !== at && settled()) setPicked(id);
    pointer.current = at;
  };

  const refresh = conversations.refresh;
  useEffect(() => {
    const onShown = () => {
      setPicked(undefined);
      pointer.current = undefined;
      setShown((count) => count + 1);
      refresh();
      input.current?.focus();
    };
    window.addEventListener(SHOWN_EVENT, onShown);
    return () => window.removeEventListener(SHOWN_EVENT, onShown);
  }, [refresh]);

  // 開いたまま読み直すと打った字が消えるので、閉じている間に、サーバーが更新されていて空のときだけ読み直す。
  useEffect(() => {
    const version = api.state().then((state) => state.version, () => undefined);
    const onHidden = () => {
      void Promise.all([version, api.state()]).then(([before, { version: now }]) => {
        if (before !== now && input.current?.value === "") window.location.reload();
      });
    };
    window.addEventListener(HIDDEN_EVENT, onHidden);
    return () => window.removeEventListener(HIDDEN_EVENT, onHidden);
  }, []);

  useEffect(() => {
    document.title = "ランチャー | CoS";
    document.body.style.background = "transparent";
    const observer = new ResizeObserver(() => reportHeight(Math.ceil(root.current!.getBoundingClientRect().height)));
    observer.observe(root.current!);
    return () => observer.disconnect();
  }, []);

  const submit = useCallback(
    (id: string) => {
      const value = input.current!.value.trim();
      sentTo.current = id;
      if (value !== "") void launch(id, value);
      else if (id === NEW_ROW) open(undefined);
    },
    [launch],
  );

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const { key, keyCode, metaKey, ctrlKey, altKey, shiftKey } = event;
    const action = actionOf({ key, keyCode, metaKey, ctrlKey, altKey, shiftKey, isComposing: event.nativeEvent.isComposing }, selected, text.includes("\n"));
    if (!action) return;
    event.preventDefault();
    if (action.name === "close") close();
    else if (action.name === "move") setPicked(moved(rows, selected, action.step));
    else if (!event.repeat) submit(action.row);
  };

  return (
    <div ref={root} data-launcher className="bg-popover text-popover-foreground border-border mx-auto flex max-w-2xl flex-col overflow-hidden rounded-2xl border">
      <div className="flex items-start gap-3 px-4 py-3">
        <SearchIcon className="text-muted-foreground mt-1.5 size-4 shrink-0" />
        <textarea
          ref={input}
          autoFocus
          rows={1}
          value={text}
          readOnly={sending}
          placeholder="CoSに話しかける"
          aria-label="CoSに話しかける"
          aria-controls="launcher-rows"
          aria-activedescendant={`launcher-row-${selected}`}
          data-testid="launcher-input"
          data-slot="input"
          className="placeholder:text-muted-foreground max-h-32 w-full resize-none bg-transparent text-lg outline-none [field-sizing:content]"
          onChange={(event) => {
            setText(event.target.value);
            if (event.target.value.trim() === "") setPicked(undefined);
            clearFailure();
          }}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onKeyDown={onKeyDown}
        />
      </div>
      <div id="launcher-rows" role="listbox" className="border-border-subtle flex flex-col gap-0.5 border-t p-1.5" onMouseDown={(event) => event.preventDefault()}>
        {rows.map((row) => {
          const Icon = row.kind === "new" ? SquarePenIcon : MessageSquareIcon;
          return (
            <button
              key={row.id}
              id={`launcher-row-${row.id}`}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={row.id === selected}
              data-row={row.id}
              data-best={row.kind === "thread" && row.best ? "true" : undefined}
              className={cn("flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm", row.id === selected && "bg-accent")}
              onMouseMove={(event) => pointed(event, row.id)}
              onClick={() => settled() && submit(row.id)}
            >
              <Icon className="text-muted-foreground size-4 shrink-0" />
              <span className="max-w-[70%] shrink-0 truncate">{titleOf(row)}</span>
              <span className="text-muted-foreground min-w-0 flex-1 truncate">{noteOf(row, text) && `— ${noteOf(row, text)}`}</span>
              <kbd className="text-muted-foreground shrink-0 font-sans text-xs">{[row.id === selected ? "⏎" : "", row.kind === "new" ? "⌘⏎" : ""].filter(Boolean).join("  ")}</kbd>
            </button>
          );
        })}
      </div>
      <div className="border-border-subtle text-muted-foreground flex items-center justify-between gap-3 border-t px-4 py-2 text-xs">
        <p role="status" data-part="launcher-status" className={cn("min-w-0 truncate", failure && "text-destructive")}>
          {failure ?? (sending ? "送信中です…" : asking ? "合う会話を探しています…" : "")}
        </p>
        <p data-part="launcher-target" data-target={selected} className="flex min-w-0 flex-1 justify-end whitespace-nowrap">
          {target.kind === "new" ? (
            "⏎ 新しい会話へ"
          ) : (
            <>
              <span className="truncate">⏎ 「{target.thread.title}」へ送る</span>
              <span className="shrink-0">・⌘⏎ 新しい会話へ</span>
            </>
          )}
        </p>
      </div>
    </div>
  );
}
