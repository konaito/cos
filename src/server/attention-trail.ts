import { existsSync } from "node:fs";
import type { Add, Found } from "./attention-log.ts";
import type { Watched } from "./attention-store.ts";
import { linkedWorktrees, madeBetween, pathOf, reposUnder, SLACK_MS, type Linked } from "./worktrees.ts";

export type Place = { conversationId: string; conversationTitle: string };
export type Sighting = Found & Place;
type WorktreeSighting = Sighting & { working: boolean };

// 同じ PR と worktree は、最後に触れた会話に1件だけ出す。
export function keepLatest<T extends Found>(map: Map<string, T>, entry: T): void {
  const known = map.get(entry.value);
  if (!known || known.at < entry.at) map.set(entry.value, entry);
}

type Scanned = { at: number; linked: Linked[]; madeBetween: (from: string, to: string) => Linked[]; pathOf: (written: string) => string | undefined };

const remember = <T>(known: Map<string, T>, key: string, find: () => T): T => {
  if (!known.has(key)) known.set(key, find());
  return known.get(key)!;
};

// コマンドの場所を解くのは realpath を数百回呼ぶので、同じ走査の間は答えを使い回す。
function scan(roots: readonly string[]): Scanned {
  const at = Date.now();
  const repos = reposUnder(roots);
  const linked = linkedWorktrees(repos);
  const made = new Map<string, Linked[]>();
  const paths = new Map<string, string | undefined>();
  return {
    at,
    linked,
    madeBetween: (from, to) => remember(made, `${from} ${to}`, () => madeBetween(linked, from, to)),
    pathOf: (written) => remember(paths, written, () => pathOf(written, repos)),
  };
}

// リポジトリの置き場の走査は、数百の worktree があると数十ミリ秒かかる。前の走査より後に作る命令が無ければ、使い回す。
export class WorktreeScan {
  #last?: Scanned;

  constructor(private readonly roots: string[]) {}

  // until までに作られた worktree が入った走査を返す。since より後に調べた分があれば、調べ直さない。
  upTo(until: number, since: number): Scanned {
    const last = this.#last;
    if (last && (last.at >= since || until + SLACK_MS < last.at)) return last;
    return (this.#last = scan(this.roots));
  }
}

// 会話のコマンドから worktree の場所を決め、控え（tracked）に書き足して、消えた後も追う。
export class WorktreeTrail {
  readonly #tracked: Record<string, Watched>;
  readonly #scan: WorktreeScan;
  readonly #since = Date.now();
  readonly #resolvedAdds: Set<string>;
  readonly #sightings = new Map<string, WorktreeSighting>();

  constructor(tracked: Record<string, Watched>, scan: WorktreeScan) {
    this.#tracked = tracked;
    this.#scan = scan;
    this.#resolvedAdds = new Set(Object.values(tracked).flatMap(({ adds = [] }) => adds));
  }

  follow(add: Add, place: Place): void {
    const scanned = this.#scan.upTo(Date.parse(add.to), this.#since);
    const made = scanned.madeBetween(add.from, add.to);
    const command = `${place.conversationId}:${add.from}`;
    for (const { path, repo, branch } of made) {
      const watched = this.#watch(path, place, add, { repo, branch });
      const { adds = [] } = watched;
      if (!adds.includes(command)) watched.adds = [...adds, command];
    }
    for (const target of add.targets) {
      const path = scanned.pathOf(target.path);
      // 文字列から場所が決まらなくても、リポジトリの側で見つかっていれば、そちらを追う。
      if (path === undefined && (made.length > 0 || this.#resolvedAdds.has(command))) continue;
      this.#watch(path ?? target.path, place, add, { branch: target.branch });
    }
  }

  // 片付いたと確かめた後に、作り直されていない場所は除く。
  sightings(conversations: readonly { id: string; title: string }[]): WorktreeSighting[] {
    // 一度見つけた worktree は、消えた後も追う。
    for (const [path, { conversationId, at }] of Object.entries(this.#tracked)) {
      const conversation = conversations.find(({ id }) => id === conversationId);
      if (conversation && !this.#sightings.has(path)) this.#sightings.set(path, { value: path, at, conversationId, conversationTitle: conversation.title, working: false });
    }
    return [...this.#sightings.values()].filter(({ value: path, at }) => {
      const closed = this.#tracked[path]?.closed;
      return closed === undefined || at > closed || existsSync(path);
    });
  }

  #watch(path: string, place: Place, { from: at, working }: Add, seed: { repo?: string; branch?: string }): Watched {
    const { conversationId } = place;
    const known = (this.#tracked[path] ??= { conversationId, at, tips: {} });
    if (known.at <= at) Object.assign(known, { conversationId, at });
    known.repo ??= seed.repo;
    if (seed.branch && (!known.closed || at > known.closed)) known.tips[seed.branch] ??= "";
    // 一度でも「作業の途中でない」と分かった場所は、後から別の bot が指しても隠さない。
    const settled = this.#sightings.get(path)?.working === false;
    keepLatest(this.#sightings, { value: path, at, ...place, working });
    if (settled || !working) this.#sightings.get(path)!.working = false;
    return known;
  }
}
