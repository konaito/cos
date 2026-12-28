import { useRef, type SyntheticEvent } from "react";

// 会話の中の画像は、届くまで高さが分からない。開いたときに末尾へ移った後で画像が伸びると、末尾の手前に残る。
// 末尾にいた読み手だけ、画像が届くたびに末尾へ寄せる。上へ動いた後は、末尾へ戻るまで寄せない。
export function useKeepBottomOnImageLoad(startsAtBottom: boolean) {
  const atBottom = useRef(startsAtBottom);
  const lastTop = useRef(0);

  const onScroll = ({ currentTarget: viewport }: SyntheticEvent<HTMLElement>) => {
    const { scrollTop, scrollHeight, clientHeight } = viewport;
    // 画像が伸びただけの移動は下向きか動かないので、末尾にいた扱いを保つ。
    if (scrollHeight - scrollTop - clientHeight <= 1) atBottom.current = true;
    else if (scrollTop < lastTop.current) atBottom.current = false;
    lastTop.current = scrollTop;
  };

  const onImageSettled = ({ currentTarget: viewport }: SyntheticEvent<HTMLElement>) => {
    // 読み手が上へ動かした直後は、scroll の知らせより画像が先に届くことがある。
    if (!atBottom.current || viewport.scrollTop < lastTop.current) return;
    viewport.scrollTo({ top: viewport.scrollHeight, behavior: "instant" });
  };

  return { onScroll, onLoadCapture: onImageSettled, onErrorCapture: onImageSettled };
}
