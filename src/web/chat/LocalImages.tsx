import { useRef, useState } from "react";
import { fileUrl, localImagePaths } from "@/lib/localImages";
import { cn } from "@/lib/utils";

// 透けた画像が、明るい背景でも暗い背景でも見えるように敷く色。
const BACKDROP = "bg-neutral-200 dark:bg-neutral-600";

function LocalImage({ path }: { path: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [state, setState] = useState<"loading" | "shown" | "failed">("loading");
  const [actual, setActual] = useState(false);
  const name = path.slice(path.lastIndexOf("/") + 1);
  const src = fileUrl(path);
  // 配れないパス（無い、置き場の外、画像でない）は、本文の文字だけを残す。
  if (state === "failed") return null;
  return (
    <figure data-part="local-image" data-path={path} data-state={state} className="my-3 max-w-full">
      <button
        type="button"
        aria-label={`${name}を大きく表示`}
        onClick={() => {
          setActual(false);
          dialog.current?.showModal();
        }}
        className="border-border/60 focus-visible:ring-ring/50 block max-w-full cursor-zoom-in overflow-hidden rounded-lg border outline-none focus-visible:ring-2"
      >
        <img src={src} alt={name} onLoad={() => setState("shown")} onError={() => setState("failed")} className={cn("block h-auto max-h-96 max-w-full min-w-16", BACKDROP)} />
      </button>
      <figcaption className="text-muted-foreground mt-1 truncate text-xs">{name}</figcaption>
      <dialog
        ref={dialog}
        aria-label={name}
        className="bg-background text-foreground m-auto max-h-[95dvh] max-w-[95vw] overflow-auto rounded-lg border p-2 backdrop:bg-black/70"
        onClick={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.close();
        }}
      >
        <div className="bg-background sticky top-0 left-0 flex items-center justify-between gap-3 pb-2 text-xs">
          <span className="truncate">{name}</span>
          <button type="button" data-testid="close-image" onClick={() => dialog.current?.close()} className="hover:bg-muted shrink-0 rounded-md border px-2 py-1">
            閉じる
          </button>
        </div>
        <button type="button" aria-label={actual ? "画面に合わせる" : "原寸で表示"} data-actual={actual} onClick={() => setActual(!actual)} className={cn("block", actual ? "cursor-zoom-out" : "cursor-zoom-in")}>
          <img src={src} alt={name} className={cn("block min-w-16", BACKDROP, actual ? "max-w-none" : "max-h-[calc(95dvh-4rem)] max-w-full")} />
        </button>
      </dialog>
    </figure>
  );
}

export function LocalImages({ text }: { text: string }) {
  return localImagePaths(text).map((path) => <LocalImage key={path} path={path} />);
}
