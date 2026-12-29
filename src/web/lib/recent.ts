export type Recent = {
  order: readonly string[];
  walk: { list: readonly string[]; index: number } | undefined;
};

export const NO_RECENT: Recent = { order: [], walk: undefined };

const toFront = (order: readonly string[], id: string) => (order[0] === id ? order : [id, ...order.filter((other) => other !== id)]);

export function visit(recent: Recent, id: string | undefined): Recent {
  if (recent.walk || id === undefined) return recent;
  return { order: toFront(recent.order, id), walk: undefined };
}

// たどっている間は順番を変えず、commit で今の会話を先頭にする。
export function step(
  recent: Recent,
  current: string | undefined,
  direction: 1 | -1,
  alive: (id: string) => boolean,
): { recent: Recent; to: string | undefined } {
  const list = recent.walk?.list ?? (current === undefined ? recent.order : toFront(recent.order, current));
  const from = recent.walk?.index ?? (current === undefined ? -1 : 0);
  const start = from === -1 && direction === -1 ? 0 : from;
  for (let count = 1; count <= list.length; count++) {
    const index = (((start + direction * count) % list.length) + list.length) % list.length;
    const to = list[index]!;
    if (to !== current && alive(to)) return { recent: { order: recent.order, walk: { list, index } }, to };
  }
  return { recent, to: undefined };
}

export function commit(recent: Recent, current: string | undefined): Recent {
  if (!recent.walk) return recent;
  return visit({ order: recent.order, walk: undefined }, current);
}
