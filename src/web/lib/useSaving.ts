import { useState } from "react";
import { reasonText } from "./format.ts";
import type { useResource } from "./useResource.ts";

// 保存が重なったら、最後の分の返事と失敗だけを渡す。前の分の返事で、後から選んだ値を戻さない。
export function lastSaveOnly() {
  let last = 0;
  return async <T>(send: () => Promise<T>, saved: (data: T) => void, failed: (reason: unknown) => void): Promise<void> => {
    const turn = ++last;
    try {
      const data = await send();
      if (turn === last) saved(data);
    } catch (reason) {
      if (turn === last) failed(reason);
    }
  };
}

// 選んだ値をすぐ画面に出して保存する。保存の返事は、次に読み直すまで使う。
export function useSaving<T>(loaded: ReturnType<typeof useResource<T>>) {
  const [saved, setSaved] = useState<{ from: T | undefined; data: T }>();
  const [failure, setFailure] = useState<string>();
  const [inTurn] = useState(lastSaveOnly);
  const data = saved && saved.from === loaded.data ? saved.data : loaded.data;
  const save = (optimistic: T, send: () => Promise<T>) => {
    setFailure(undefined);
    setSaved({ from: loaded.data, data: optimistic });
    return inTurn(
      send,
      (confirmed) => setSaved({ from: loaded.data, data: confirmed }),
      (reason) => {
        setSaved(undefined);
        setFailure(reasonText(reason));
        loaded.refresh();
      },
    );
  };
  return { data, failure, save };
}
