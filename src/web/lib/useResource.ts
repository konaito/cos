import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { reasonText } from "./format.ts";
import { Latest } from "./latest.ts";
import { useLatest } from "./useLatest.ts";

export type Resource<T> = { data?: T; error?: string; reason?: unknown; refresh: () => void };

// whileHidden は、裏のタブでも読み続ける。oneAtATime は、前の取得が返る前に次を重ねない。
export function useResource<T>(load: (signal: AbortSignal) => Promise<T>, intervalMs: number, { whileHidden = false, oneAtATime = false } = {}): Resource<T> {
  const [data, setData] = useState<T>();
  const [reason, setReason] = useState<unknown>();
  const latestLoad = useLatest(load);
  const [latest] = useState(
    () =>
      new Latest<T>(
        (value) => {
          setData(value);
          setReason(undefined);
        },
        setReason,
        Date.now,
        oneAtATime,
      ),
  );

  const refresh = useCallback(() => latest.start(latestLoad.current), [latest, latestLoad]);

  useEffect(() => {
    refresh();
    return () => latest.stop();
  }, [latest, refresh]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (whileHidden || document.visibilityState === "visible") latest.poll(latestLoad.current);
    }, intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs, latest, latestLoad, whileHidden]);

  const error = reason === undefined ? undefined : reasonText(reason);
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

const dayNow = () => new Date().toDateString();

function watchDay(onChange: () => void): () => void {
  const timer = setInterval(onChange, 30_000);
  return () => clearInterval(timer);
}

export function useToday(): string {
  return useSyncExternalStore(watchDay, dayNow, dayNow);
}
