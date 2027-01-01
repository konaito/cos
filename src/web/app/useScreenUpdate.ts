import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api.ts";
import { lossesOf, nextStep, readTried, screenOfHtml, screenOfPage, writeTried, type Loss } from "../lib/screenUpdate.ts";
import { holdsOf } from "./screenHolds.ts";

const CHECK_MS = 30_000;
const CHECK_TIMEOUT_MS = 5_000;

export type ScreenUpdate = { losses: () => Loss[]; reload: () => void };

export function watchScreen(built: string, onBehind: (behind: boolean) => void, timeoutMs = CHECK_TIMEOUT_MS): () => void {
  let stopped = false;
  let checking = false;
  const check = async () => {
    const response = await fetch("/", { cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return;
    const served = screenOfHtml(await response.text());
    if (served === undefined || served === built) return onBehind(false);
    // 更新の入れ替えの途中は、サーバーがこれから起こし直る。済んでから知らせる。
    const { update } = await api.state(AbortSignal.timeout(timeoutMs));
    if (stopped || update?.holding || update?.phase === "applying") return;
    const now = Date.now();
    const step = nextStep({ built, served, now, hidden: document.visibilityState === "hidden", holds: holdsOf(), tried: readTried() });
    if (step === "reload" && writeTried({ screen: served, at: now })) return window.location.reload();
    onBehind(step !== "none");
  };
  // サーバーにつながらない間と、時間切れの回は、次の回にまた見る。
  // 返らない取得を重ねると、1ホストあたりの接続の枠を使い切り、回線が戻った後の送信が待たされる。
  const look = () => {
    if (checking) return;
    checking = true;
    void check()
      .catch(() => undefined)
      .finally(() => (checking = false));
  };
  const timer = setInterval(look, CHECK_MS);
  document.addEventListener("visibilitychange", look);
  look();
  return () => {
    stopped = true;
    clearInterval(timer);
    document.removeEventListener("visibilitychange", look);
  };
}

// 新しい版の画面が配られているときだけ返す。隠れていて失う物が無ければ、自分で読み直す。
export function useScreenUpdate(): ScreenUpdate | undefined {
  const [built] = useState(() => screenOfPage(document));
  const [behind, setBehind] = useState(false);

  useEffect(() => (built === undefined ? undefined : watchScreen(built, setBehind)), [built]);

  return useMemo(() => (behind ? { losses: () => lossesOf(holdsOf()), reload: () => window.location.reload() } : undefined), [behind]);
}
