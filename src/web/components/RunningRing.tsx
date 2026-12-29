import { cn } from "@/lib/utils";

const SIZE = 22;
const STROKE = 2;
const CENTER = SIZE / 2;
const RADIUS = (SIZE - STROKE) / 2;
const ARC_START_DEGREES = 204;

function digitSize(count: number): string {
  if (count < 10) return "text-[12px]";
  return count < 100 ? "text-[10px]" : "text-[8px]";
}

export function RunningRing({ count, className }: { count: number; className?: string }) {
  const circle = { cx: CENTER, cy: CENTER, r: RADIUS, fill: "none", stroke: "currentColor", strokeWidth: STROKE };
  return (
    <span
      data-part="running-ring"
      data-running-count={count}
      className={cn("text-muted-foreground relative inline-flex size-[22px] shrink-0 items-center justify-center", className)}
    >
      <svg aria-hidden viewBox={`0 0 ${SIZE} ${SIZE}`} className="absolute inset-0 size-full! animate-spin [animation-duration:1.6s] motion-reduce:animate-none">
        <circle {...circle} className="opacity-20" />
        <circle {...circle} pathLength={2} strokeDasharray="1 1" transform={`rotate(${ARC_START_DEGREES} ${CENTER} ${CENTER})`} />
      </svg>
      {count > 0 && (
        <span aria-hidden className={cn("relative leading-none font-medium tracking-tight tabular-nums", digitSize(count))}>
          {count}
        </span>
      )}
      <span className="sr-only">{count > 0 ? `${count}体が実行中` : "実行中"}</span>
    </span>
  );
}
