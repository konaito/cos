import { useState } from "react";
import { Button } from "@/components/ui/button";
import { LOSSES, type Loss } from "../lib/screenUpdate.ts";
import type { ScreenUpdate } from "./useScreenUpdate.ts";

// 失う物が無ければすぐ読み直し、あれば挙げてからもう一度押させる。
export function ScreenNotice({ screen }: { screen: ScreenUpdate }) {
  const [losing, setLosing] = useState<Loss[]>([]);
  const press = () => {
    const now = screen.losses();
    if (now.every((loss) => losing.includes(loss))) screen.reload();
    else setLosing(now);
  };
  return (
    <div className="flex flex-col items-start gap-2">
      <p>新しい版の画面があります。書きかけの文と、動いている返事は残ります。</p>
      {losing.length > 0 && (
        <div role="alert">
          <p>再読み込みすると、次の物は失われます。</p>
          <ul className="list-disc pl-5">
            {losing.map((loss) => (
              <li key={loss} data-loses={loss}>
                {LOSSES[loss]}
              </li>
            ))}
          </ul>
        </div>
      )}
      <Button type="button" size="sm" variant="outline" data-testid="reload-screen" onClick={press}>
        {losing.length > 0 ? "失っても再読み込み" : "再読み込み"}
      </Button>
    </div>
  );
}
