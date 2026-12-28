import { useCallback, useEffect, useRef, useState } from "react";
import { Latest } from "./latest.ts";

export type Resource<T> = { data?: T; error?: string; reason?: unknown; refresh: () => void };

// whileHidden は、裏のタブでも読み続ける。
export function useResource<T>(load: (signal: AbortSignal) => Promise<T>, intervalMs: number, whileHidden = false): Resource<T> {
  const [data, setData] = useState<T>();
  const [reason, setReason] = useState<unknown>();
  const loadRef = useRef(load);
  loadRef.current = load;
  const [latest] = useState(
    () =>
      new Latest<T>((value) => {
        setData(value);
        setReason(undefined);
      }, setReason),
  );

  const refresh = useCallback(() => latest.start(loadRef.current), [latest]);

  useEffect(() => {
    refresh();
    return () => latest.stop();
  }, [latest, refresh]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (whileHidden || document.visibilityState === "visible") latest.poll(loadRef.current);
    }, intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs, latest, whileHidden]);

  const error = reason === undefined ? undefined : reason instanceof Error ? reason.message : String(reason);
  return { data, error, reason, refresh };
}

export function useSteady<T>(value: T | undefined, delayMs: number): T | undefined {
  const [steady, setSteady] = useState<T>();
  useEffect(() => {
    if (value === undefined) {
      setSteady(undefined);
      return;
    }
    const timer = setTimeout(() => setSteady(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return value === undefined ? undefined : steady;
}

export function useNow(intervalMs: number, active = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs, active]);
  return now;
}
