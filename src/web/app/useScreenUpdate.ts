import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api.ts";
import { lossesOf, nextStep, readTried, screenOfHtml, screenOfPage, writeTried, type Loss } from "../lib/screenUpdate.ts";
import { holdsOf } from "./screenHolds.ts";

const CHECK_MS = 30_000;

export type ScreenUpdate = { losses: () => Loss[]; reload: () => void };

// 新しい版の画面が配られているときだけ返す。隠れていて失う物が無ければ、自分で読み直す。
export function useScreenUpdate(): ScreenUpdate | undefined {
  const [built] = useState(() => screenOfPage(document));
  const [behind, setBehind] = useState(false);

  useEffect(() => {
    if (built === undefined) return;
    let stopped = false;
    const check = async () => {
      const response = await fetch("/", { cache: "no-store" });
      if (!response.ok) return;
      const served = screenOfHtml(await response.text());
      if (served === undefined || served === built) return setBehind(false);
      // 更新の入れ替えの途中は、サーバーがこれから起こし直る。済んでから知らせる。
      const { update } = await api.state();
      if (stopped || update?.holding || update?.phase === "applying") return;
      const now = Date.now();
      const step = nextStep({ built, served, now, hidden: document.visibilityState === "hidden", holds: holdsOf(), tried: readTried() });
      if (step === "reload" && writeTried({ screen: served, at: now })) return window.location.reload();
      setBehind(step !== "none");
    };
    // サーバーにつながらない間は、次の回にまた見る。
    const look = () => void check().catch(() => undefined);
    const timer = setInterval(look, CHECK_MS);
    document.addEventListener("visibilitychange", look);
    look();
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", look);
    };
  }, [built]);

  return useMemo(() => (behind ? { losses: () => lossesOf(holdsOf()), reload: () => window.location.reload() } : undefined), [behind]);
}
