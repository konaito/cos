import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

// add_bot で足した bot に許した道具の控え。書くのはサーバーだけ。
export const grantsDir = (home: string) => join(home, "grants");

const Added = z.strictObject({ tools: z.array(z.string()), access: z.enum(["none", "read", "write"]) });
export type AddedBot = z.infer<typeof Added>;

// seeded は、この控えができる前に足した bot を写し終えたか。
const State = z.strictObject({ seeded: z.boolean(), bots: z.record(z.string(), Added) });
type State = z.infer<typeof State>;

const Sealed = z.object({ body: z.string(), mac: z.string() });
const KEY = /^[0-9a-f]{64}$/;
const file = (home: string) => join(grantsDir(home), "bots.json");
const keyFile = (home: string) => join(grantsDir(home), "key");
const seal = (key: string, body: string) => createHmac("sha256", Buffer.from(key, "hex")).update(`cos-grants-v1\n${body}`).digest();

function readKey(home: string): string | undefined {
  if (!existsSync(keyFile(home))) return undefined;
  const key = readFileSync(keyFile(home), "utf8").trim();
  return KEY.test(key) ? key : undefined;
}

function load(home: string): State {
  if (!existsSync(file(home))) return { seeded: false, bots: {} };
  try {
    const { body, mac } = Sealed.parse(JSON.parse(readFileSync(file(home), "utf8")));
    const key = readKey(home);
    const given = Buffer.from(mac, "hex");
    const expected = key === undefined ? undefined : seal(key, body);
    if (!expected || given.length !== expected.length || !timingSafeEqual(given, expected)) throw new Error("署名が合わない");
    return State.parse(JSON.parse(body));
  } catch (error) {
    // 読めない控えでは何も許さない。写し直しもしない。
    console.error(`足した bot の許可の控えを読めないので、どれも使わない（${String(error).slice(0, 160)}）`);
    return { seeded: true, bots: {} };
  }
}

function writeAtomic(path: string, text: string): void {
  const draft = `${path}.${crypto.randomUUID()}.tmp`;
  writeFileSync(draft, text, { mode: 0o600 });
  renameSync(draft, path);
}

function save(home: string, state: State): void {
  mkdirSync(grantsDir(home), { recursive: true, mode: 0o700 });
  chmodSync(grantsDir(home), 0o700);
  let key = readKey(home);
  if (key === undefined) writeAtomic(keyFile(home), (key = randomBytes(32).toString("hex")));
  const body = JSON.stringify(state);
  writeAtomic(file(home), JSON.stringify({ body, mac: seal(key, body).toString("hex") }));
}

export function readGrants(home: string): Map<string, AddedBot> {
  return new Map(Object.entries(load(home).bots));
}

export function recordGrant(home: string, name: string, added: AddedBot): void {
  const { seeded, bots } = load(home);
  save(home, { seeded, bots: { ...bots, [name]: added } });
}

// 一度だけ呼ぶ側の found を控えに写す。found が undefined なら、まだ調べられないので、次にもう一度試す。
export function seedOnce(home: string, find: () => Record<string, AddedBot> | undefined): void {
  const { seeded, bots } = load(home);
  if (seeded) return;
  const found = find();
  if (found) save(home, { seeded: true, bots: { ...found, ...bots } });
}
