import { useRef, type RefObject } from "react";

// 描画のたびに中身を入れ替える ref。作り直さない関数から、最後に描画したときの値を読む。
export function useLatest<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}
