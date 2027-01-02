import { useEffect, useRef } from "react";
import { api } from "../lib/api.ts";
import { HIDDEN_EVENT, SHOWN_EVENT } from "./bridge.ts";

const warm = (drop?: true) => void api.warm({ drop }).catch(() => {});

// 開いたときと打ち始めに、新しい会話の返事に使う準備を頼む。入力の文は送らない。
export function useWarm(input: string) {
  const typing = input.trim() !== "";
  // 新しい会話へ送って隠れるときは、サーバーがこれから引き取るので捨てない。
  const keeping = useRef(false);

  useEffect(() => {
    if (typing) warm();
  }, [typing]);

  useEffect(() => {
    const onShown = () => {
      keeping.current = false;
      warm();
    };
    const onHidden = () => {
      if (!keeping.current) warm(true);
    };
    window.addEventListener(SHOWN_EVENT, onShown);
    window.addEventListener(HIDDEN_EVENT, onHidden);
    return () => {
      window.removeEventListener(SHOWN_EVENT, onShown);
      window.removeEventListener(HIDDEN_EVENT, onHidden);
    };
  }, []);

  return {
    keep: () => {
      keeping.current = true;
    },
  };
}
