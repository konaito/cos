import { useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { mono } from "@/components/assistant-ui/elements/surfaces";
import { cn } from "@/lib/utils";

export type ScrollLineProps = Omit<ComponentProps<"span">, "children"> & {
  text: string;
  // text が省かれた物かもしれないとき true。はみ出していなくても、キーボードで選べるようにする。
  more?: boolean;
  // 続きを読もうとした。deliberate は、選んだか押したとき。横に動かしただけのときは false。
  onWant?: (deliberate: boolean) => void;
};

// コマンドやパスを折り返さずに出す箱。はみ出した分は、箱の中だけを横に動かして読む。
// スクロールバーは出さない。出すと、文字に重なるか、行の高さが変わる。
export function ScrollLine({ text, more = false, onWant, className, ...props }: ScrollLineProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const [overflowing, setOverflowing] = useState(false);

  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    const measure = () => setOverflowing(box.scrollWidth > box.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [text]);

  return (
    <span
      ref={ref}
      data-part="scroll-line"
      role="group"
      aria-label={text}
      tabIndex={overflowing || more ? 0 : undefined}
      onScroll={() => onWant?.(false)}
      onFocus={() => onWant?.(true)}
      onPointerDown={() => onWant?.(true)}
      className={cn(
        mono,
        "bg-foreground/[0.06] text-foreground/70 focus-visible:ring-ring/50 block min-w-0 overflow-x-auto overflow-y-hidden overscroll-x-contain rounded-md px-1.5 py-0.5 whitespace-nowrap outline-none [scrollbar-width:none] focus-visible:ring-1 focus-visible:ring-inset",
        className,
      )}
      {...props}
    >
      {text}
    </span>
  );
}
