import { useState } from "react";
import { reasonText } from "./format.ts";
import type { useResource } from "./useResource.ts";

// 選んだ値をすぐ画面に出して保存する。保存の返事は、次に読み直すまで使う。
export function useSaving<T>(loaded: ReturnType<typeof useResource<T>>) {
  const [saved, setSaved] = useState<{ from: T | undefined; data: T }>();
  const [failure, setFailure] = useState<string>();
  const data = saved && saved.from === loaded.data ? saved.data : loaded.data;
  const save = async (optimistic: T, send: () => Promise<T>) => {
    setFailure(undefined);
    setSaved({ from: loaded.data, data: optimistic });
    try {
      setSaved({ from: loaded.data, data: await send() });
    } catch (error) {
      setSaved(undefined);
      setFailure(reasonText(error));
      loaded.refresh();
    }
  };
  return { data, failure, save };
}
