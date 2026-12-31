// gh の上限の読み取りと、CoS が打った gh の数の記録。

export type Exec = (cmd: string[], timeout?: number) => Promise<{ code: number; stdout?: string; out?: string }>;

export const headerOf = (response: string, name: string) => new RegExp(`^${name}:[ \\t]*([^\\r\\n]*[^\\s])`, "im").exec(response)?.[1];

export const clockOf = (at: number) => new Date(at).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });

type Bucket = { remaining: number; resetAt: number; retryAt?: number };

// GraphQL の枠は、同じアカウントでも応答ごとに別の数え方が返ることがあり、gh api rate_limit は使い切った方を返すとは限らない。
// そのため GraphQL の応答のヘッダを読む。使い切った枠への問い合わせは、枠を減らさない。
export async function graphqlBuckets(exec: Exec, done: (found: Bucket) => boolean = () => false, attempts = 4): Promise<Bucket[]> {
  const found = new Map<number, Bucket>();
  for (let i = 0; i < attempts; i++) {
    const answer = await exec(["gh", "api", "graphql", "-i", "-f", "query={viewer{login}}"], 10_000);
    const response = answer.stdout ?? answer.out ?? "";
    const remaining = headerOf(response, "x-ratelimit-remaining");
    const reset = headerOf(response, "x-ratelimit-reset");
    const retry = headerOf(response, "retry-after");
    if (remaining === undefined || reset === undefined) continue;
    const bucket = { remaining: Number(remaining), resetAt: Number(reset) * 1000, ...(retry ? { retryAt: Date.now() + Number(retry) * 1000 } : {}) };
    found.set(bucket.resetAt, bucket);
    if (done(bucket)) break;
  }
  return [...found.values()];
}

const spent = (bucket: Bucket) => bucket.remaining === 0 || bucket.retryAt !== undefined;

export async function limitUntil(exec: Exec): Promise<number | undefined> {
  const bucket = (await graphqlBuckets(exec, spent).catch(() => [])).find(spent);
  return bucket && (bucket.retryAt ?? bucket.resetAt);
}

// 断りの文に足すだけで、通すかどうかには使わない。
export async function limitNote(exec: Exec, failure: string): Promise<string> {
  if (!/rate limit/i.test(failure)) return "";
  const at = await limitUntil(exec);
  return at === undefined
    ? "（GitHub の API の上限。解ける時刻は読めないので、10分ほど空けて打ち直す）"
    : `（GitHub の API の上限。${clockOf(at)}に解けるので、それまで打ち直さない）`;
}

const counts = new Map<string, number>();
let core: string | undefined;

export const countGh = (kind: string) => counts.set(kind, (counts.get(kind) ?? 0) + 1);
export const seeCore = (remaining: string, resetAt: number) => (core = `${remaining}（${clockOf(resetAt)}に戻る）`);

export async function reportGh(exec: Exec, log: (line: string) => void = console.log): Promise<void> {
  if (counts.size === 0) return;
  const used = [...counts].map(([kind, count]) => `${kind} ${count}回`).join("、");
  counts.clear();
  const graphql = (await graphqlBuckets(exec, () => false, 3)).map((bucket) => `${bucket.remaining}（${clockOf(bucket.resetAt)}に戻る）`);
  log(`gh の使用（前の記録から）: ${used}。残り REST ${core ?? "不明"}、GraphQL ${graphql.join(" と ") || "不明"}`);
}
