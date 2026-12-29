import { ChevronRightIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

// reveal が変わるたびに開く。
export function Section(props: { part: string; label: string; hint?: string; defaultOpen: boolean; reveal?: number; children: ReactNode }) {
  const [open, setOpen] = useState(props.defaultOpen);
  useEffect(() => {
    if (props.reveal !== undefined) setOpen(true);
  }, [props.reveal]);
  return (
    <details data-part={props.part} open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="group/section">
      <summary className="text-muted-foreground hover:text-foreground/90 focus-visible:ring-ring/50 flex cursor-pointer list-none items-center gap-2 rounded-md py-1 text-[13.5px] transition-colors outline-none focus-visible:ring-1">
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 opacity-60 transition-transform duration-200 group-open/section:rotate-90 motion-reduce:transition-none"
        />
        <span className="shrink-0">{props.label}</span>
        {props.hint && <span className="ms-auto shrink-0 text-xs">{props.hint}</span>}
      </summary>
      <div className="ps-5.5 pt-1.5 pb-2">{props.children}</div>
    </details>
  );
}
