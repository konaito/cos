import { useState } from "react";
import { useNow, useSteady } from "../lib/useResource.ts";

const SHOW_AFTER_MS = 2000;
const LONG_MS = 10_000;

function Elapsed({ filled }: { filled: boolean }) {
  const [startedAt] = useState(() => Date.now() - SHOW_AFTER_MS);
  const elapsed = Math.max(SHOW_AFTER_MS, useNow(1000) - startedAt);
  return (
    <div data-part="waiting" data-filled={filled} className="text-muted-foreground flex flex-col gap-0.5 text-sm">
      <p>
        <span role="status">{filled ? "続きが届いているか、サーバーに確かめています" : "サーバーから会話が届くのを待っています"}</span>
        <span aria-hidden className="ms-2 tabular-nums">
          {Math.floor(elapsed / 1000)}秒
        </span>
      </p>
      {elapsed >= LONG_MS && <p className="text-xs">返事が遅れています。つなぎ直しながら待ち、届きしだい表示します。</p>}
    </div>
  );
}

export function WaitingNote({ waiting, filled }: { waiting: boolean; filled: boolean }) {
  return useSteady(waiting || undefined, SHOW_AFTER_MS) ? <Elapsed filled={filled} /> : null;
}
