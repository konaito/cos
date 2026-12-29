import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";

export type AccessSettings = { teamDomain: string; audience: string; verifyClientId: string; ownerEmail?: string | undefined };

// notOwner は、ログインした人が持ち主でないとき。middleware が、権限が無いことを伝える画面を返す。
export type Decision = { ok: true } | { ok: false; status: 401 | 403 | 500; error: string; notOwner?: true };

const denied = { ok: false, status: 403, error: "この画面を使う権限がありません" } as const;

// 大文字と小文字をそろえるのは ASCII だけ。toLowerCase は、別の文字（ケルビン記号など）を ASCII の字に変える。
const foldAscii = (value: string) => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

// 持ち主が決まっていなければ、誰も持ち主にしない。
function isOwner(email: string, ownerEmail: string | undefined): boolean {
  const owner = ownerEmail?.trim();
  if (!owner) {
    console.warn("COS_OWNER_EMAIL is not set");
    return false;
  }
  return foldAscii(email) === foldAscii(owner);
}

let cached: { teamDomain: string; keys: JWTVerifyGetKey } | undefined;

function keysFor(teamDomain: string): JWTVerifyGetKey {
  if (cached?.teamDomain !== teamDomain) {
    cached = { teamDomain, keys: createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`)) };
  }
  return cached.keys;
}

export function decide(payload: JWTPayload, path: string, verifyClientId: string, ownerEmail: string | undefined): Decision {
  if (typeof payload.email === "string" && payload.email !== "") {
    return isOwner(payload.email, ownerEmail) ? { ok: true } : { ...denied, notOwner: true };
  }
  const clientId = payload.common_name;
  if (typeof clientId !== "string" || clientId === "") return denied;
  if (path.startsWith("/__void/")) return { ok: true };
  return clientId === verifyClientId ? { ok: true } : denied;
}

export async function authorize(
  token: string | undefined,
  path: string,
  settings: Partial<AccessSettings>,
  keys?: JWTVerifyGetKey,
): Promise<Decision> {
  const { teamDomain, audience, verifyClientId, ownerEmail } = settings;
  if (!teamDomain || !audience || !verifyClientId) return { ok: false, status: 500, error: "サイトのログインの設定がありません" };
  if (!token) return { ok: false, status: 401, error: "ログインが必要です" };
  try {
    const { payload } = await jwtVerify(token, keys ?? keysFor(teamDomain), { issuer: teamDomain, audience, algorithms: ["RS256"] });
    return decide(payload, path, verifyClientId, ownerEmail);
  } catch (error) {
    console.warn(`access jwt rejected: ${String(error)}`);
    return denied;
  }
}
