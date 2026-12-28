import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";

export type AccessSettings = { teamDomain: string; audience: string; verifyClientId: string };

export type Decision = { ok: true } | { ok: false; status: 401 | 403 | 500; error: string };

const denied: Decision = { ok: false, status: 403, error: "この画面を使う権限がありません" };

let cached: { teamDomain: string; keys: JWTVerifyGetKey } | undefined;

function keysFor(teamDomain: string): JWTVerifyGetKey {
  if (cached?.teamDomain !== teamDomain) {
    cached = { teamDomain, keys: createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`)) };
  }
  return cached.keys;
}

export function decide(payload: JWTPayload, path: string, verifyClientId: string): Decision {
  if (typeof payload.email === "string" && payload.email !== "") return { ok: true };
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
  const { teamDomain, audience, verifyClientId } = settings;
  if (!teamDomain || !audience || !verifyClientId) return { ok: false, status: 500, error: "サイトのログインの設定がありません" };
  if (!token) return { ok: false, status: 401, error: "ログインが必要です" };
  try {
    const { payload } = await jwtVerify(token, keys ?? keysFor(teamDomain), { issuer: teamDomain, audience, algorithms: ["RS256"] });
    return decide(payload, path, verifyClientId);
  } catch (error) {
    console.warn(`access jwt rejected: ${String(error)}`);
    return denied;
  }
}
