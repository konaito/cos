import { ownedName } from "./owners.ts";
import type { World } from "./world.ts";

const SECRET_FILE = /(^|\/)(\.env(?!\.(example|sample|template)$)(\.[^/]*)?|\.dev\.vars|id_(rsa|dsa|ecdsa|ed25519)|[^/]+\.(pem|p8|p12|key|jks|keystore))$/i;
const SECRET_TEXT = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_\w{20,}|\bsk-[\w-]{20,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[\w-]{35}|\bxox[abprs]-[\w-]{10,}/;
const REFERENCE = /(?<![\w.-])([\w-]+\/[\w.-]+)#\d+|github\.com\/([\w-]+\/[\w.-]+)\/(?:issues|pull)\/\d+/gi;

export function secretIn(files: string[], text: string): string | undefined {
  const file = files.find((path) => SECRET_FILE.test(path));
  if (file) return `${file} は鍵か環境変数のファイルです`;
  return SECRET_TEXT.test(text) ? "鍵の形の文字列があります" : undefined;
}

export async function publicLeak(files: string[], text: string, world: World): Promise<string | undefined> {
  const secret = secretIn(files, text);
  if (secret) return secret;
  if (world.github.privatePatterns.some((pattern) => pattern.test(text))) return "設定の privatePatterns に当たる文字列があります";
  const repos = new Set([...text.matchAll(REFERENCE)].map((match) => match[1] ?? match[2]!).filter((repo) => ownedName(repo, world.github) !== undefined));
  for (const repo of repos) {
    if ((await world.repo(repo))?.visibility !== "PUBLIC") return `private の ${repo} の番号があります`;
  }
  return undefined;
}
