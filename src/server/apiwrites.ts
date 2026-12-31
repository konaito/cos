import { resolve } from "node:path";
import { looseCommands, parseSimpleCommands, programOf, TEXT_COMMANDS } from "./commands.ts";
import { publicLeak } from "./leaks.ts";
import { ownedName, pushableRepo, upstreamRepo } from "./owners.ts";
import type { World } from "./world.ts";

const ENDPOINT_PREFIX = /^(https:\/\/api\.github\.com\/|\/(?!\/))/i;
const API_URL = /api\.github\.com\.?(?::\d+)?\/(.*)$/is;
const REPLY = /^repos\/([\w-]+\/[\w.-]+)\/pulls\/\d+\/comments\/\d+\/replies$/;
const THREADS = /^repos\/([\w-]+\/[\w.-]+)\/(?:issues|pulls)(?=$|\/)/i;
const TALKING = /(^|\/)(comments|reviews|timeline|events|notifications|discussions|activity)(\/|$)/i;
const ACROSS = /^(issues|user\/issues|orgs\/[^/]+\/issues)(?=$|\/)/i;
const SEGMENT = /^(?:[\w.@+~:,=-]|%20)+$/;
const REDIRECT = /^(\d*|&)(>>?|<)/;

type Field = { raw: boolean; key: string; value: string };
type ApiCall = { endpoint: string; method?: string; fields: Field[]; input: boolean; override: boolean; extra: string[]; others: string[] };

const VALUED: Record<string, string> = {
  "-X": "method", "--method": "method", "-f": "raw", "--raw-field": "raw", "-F": "field", "--field": "field", "--input": "input",
  "-H": "header", "--header": "header", "-q": "jq", "--jq": "jq", "-t": "template", "--template": "template", "-p": "preview", "--preview": "preview", "--cache": "cache", "--hostname": "hostname",
};

function withoutRedirects(words: string[]): string[] {
  return words.filter((word, i) => !REDIRECT.test(word) && !(i > 0 && /^(\d*|&)(>>?|<)$/.test(words[i - 1]!)));
}

function readApi(args: string[]): ApiCall {
  const call: ApiCall = { endpoint: "", fields: [], input: false, override: false, extra: [], others: [] };
  const words = withoutRedirects(args);
  for (let i = 0; i < words.length; i++) {
    // 値を取らない -i は、後ろの指定とつなげて書ける。
    const arg = words[i]!.replace(/^-i+(?=.)/, "-");
    if (!arg.startsWith("-")) {
      if (call.endpoint === "") call.endpoint = arg.replace(ENDPOINT_PREFIX, "");
      else call.extra.push(arg);
      continue;
    }
    const at = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const joined = !arg.startsWith("--") && arg.length > 2;
    const name = at > 0 ? arg.slice(0, at) : joined ? arg.slice(0, 2) : arg;
    const kind = VALUED[name];
    if (kind === undefined) {
      call.others.push(arg);
      continue;
    }
    const value = at > 0 ? arg.slice(at + 1) : joined ? arg.slice(2) : (words[++i] ?? "");
    if (kind === "method") call.method = value.toUpperCase();
    else if (kind === "input") call.input = true;
    else if (kind === "raw" || kind === "field") {
      const equals = value.indexOf("=");
      call.fields.push({ raw: kind === "raw", key: equals < 0 ? value : value.slice(0, equals), value: equals < 0 ? "" : value.slice(equals + 1) });
    } else if (kind !== "jq") {
      call.others.push(name);
      if (kind === "header" && /^\s*x-http-method-override\s*:/i.test(value)) call.override = true;
    }
  }
  return call;
}

const writes = ({ method, fields, input, override }: ApiCall) => override || (method === undefined ? fields.length > 0 || input : method !== "GET" && method !== "HEAD");

// 読むだけだと文面から分かる query だけを読みとする。
function mutates({ fields, input }: ApiCall): boolean {
  // gh は同じ名前の指定のうち後ろの値を送るので、query は1つだけにする。
  const [query, ...more] = fields.filter((field) => /^query($|\[)/.test(field.key));
  if (input || !query || query.key !== "query" || more.length > 0) return true;
  const text = query.value.trim();
  if (!query.raw && text.startsWith("@")) return true;
  return !/^(\{|query\b|fragment\b|#)/.test(text) || /\bmutation\b/.test(text);
}

type Reply = { repo: string; body: Field };

export function reviewReply(args: string[]): Reply | undefined {
  const call = readApi(args);
  const repo = REPLY.exec(call.endpoint)?.[1];
  const [body, ...more] = call.fields;
  if (!repo || call.input || call.others.length > 0 || call.extra.length > 0 || (call.method !== undefined && call.method !== "POST")) return undefined;
  return body && body.key === "body" && more.length === 0 ? { repo, body } : undefined;
}

async function replyViolation(command: string, { repo, body }: Reply, cwd: string, world: World): Promise<string | undefined> {
  const parsed = parseSimpleCommands(command);
  if ("unreadable" in parsed || parsed.segments.length !== 1) return "返事の投稿は、変数を使わない単独のコマンドで実行してください（形を直す: gh api repos/<持ち主>/<repo>/pulls/<番号>/comments/<ID>/replies -F body=@<本文のファイル>）";
  const facts = ownedName(repo, world.github) === undefined ? await upstreamRepo(repo, world) : await pushableRepo(repo, world);
  if (typeof facts === "string") return facts;
  if (facts.visibility === "PRIVATE") return undefined;
  let text = body.value;
  if (!body.raw && text.startsWith("@")) {
    const file = text.slice(1);
    const full = resolve(cwd, file.replace(/^~(?=\/)/, world.home));
    if (file === "-" || !world.exists(full)) return `${repo} は public で、本文のファイル ${file} を読み込めません。先に書いておいてください（形を直す）`;
    text = world.read(full);
  }
  const leak = await publicLeak([], text, world);
  return leak ? `${repo} は public です。返事の本文を確認したところ、${leak}` : undefined;
}

// gh と curl は宛先をほぼ書いたまま送る。大文字、//、.、..、% などを GitHub がどう読むかは確かめられないので、
// 書き込みと graphql の宛先は、この形のものだけを判定する。
function plainPath(endpoint: string): string | undefined {
  const parts = endpoint.split("?")[0]!.replace(/\/$/, "").split("/");
  const first = parts[0]!;
  if (first !== first.toLowerCase() || first === "repositories") return undefined;
  return parts.every((part) => SEGMENT.test(part) && part !== "." && part !== "..") ? parts.join("/") : undefined;
}

function writesOutside(path: string, world: World): boolean {
  const thread = THREADS.exec(path);
  if (thread) return ownedName(thread[1]!, world.github) === undefined;
  const repo = /^repos\/([\w-]+\/[\w.-]+)\//.exec(path)?.[1];
  if (TALKING.test(path)) return repo === undefined || ownedName(repo, world.github) === undefined;
  return ACROSS.test(path);
}

const CURL_SWITCHES = "sSLfivIk";
const CURL_VALUED: Record<string, string> = { H: "header", d: "data", o: "output", w: "write-out", m: "max-time", u: "user", A: "user-agent", D: "dump-header" };
const CURL_LONG_SWITCHES = new Set(["--silent", "--show-error", "--location", "--fail", "--fail-with-body", "--include", "--head", "--verbose", "--compressed"]);
const CURL_LONG_VALUED = new Set([...Object.values(CURL_VALUED), "data-urlencode", "retry"].map((name) => `--${name}`));
const SHORT = new RegExp(`^-([${CURL_SWITCHES}G]*)(?:([${Object.keys(CURL_VALUED).join("")}])(.*))?$`, "s");

// 知っている指定だけでできた形を読みとする。curl は長い指定を省いて書け、設定ファイルからも指定を足せるため。
function curlReads(args: string[]): boolean {
  let get = false;
  let data = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-") || CURL_LONG_SWITCHES.has(arg)) continue;
    const method = /^(?:-[sSLfivIk]*X|--request=?)(.*)$/.exec(arg);
    if (method) {
      if (!/^(GET|HEAD)$/i.test(method[1] || (args[++i] ?? ""))) return false;
      continue;
    }
    if (arg === "--get") {
      get = true;
      continue;
    }
    let name: string;
    let value: string;
    const short = SHORT.exec(arg);
    if (CURL_LONG_VALUED.has(arg)) {
      name = arg.slice(2);
      value = args[++i] ?? "";
    } else if (short) {
      if (short[1]!.includes("G")) get = true;
      if (short[2] === undefined) continue;
      name = CURL_VALUED[short[2]]!;
      value = short[3] || (args[++i] ?? "");
    } else return false;
    if (name === "header" && /^\s*(@|x-http-method-override\s*:)/i.test(value)) return false;
    if (name === "data" || name === "data-urlencode") data = true;
  }
  return get || !data;
}

function wgetReads(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-") || /^(-q|-S|--quiet|-qO-|--output-document=.*)$/.test(arg)) continue;
    if (/^(-O|-qO|--output-document)$/.test(arg)) i++;
    else return false;
  }
  return true;
}

const REFUSED = "ほかの人のリポジトリの issue と PR に API で書けるのは、実装の bot がするレビューのコメントへの返事だけです";
const UNREADABLE = `${REFUSED}。自分のリポジトリなら、宛先を repos/<持ち主>/<repo>/… の形で、変数や % を使わずに書いてください（形を直す）`;
const GRAPHQL = "gh api graphql は、読むだけの query を1つ、変数の展開を使わずに書いた形にしてください。書き込み（mutation）はできません（形を直す: gh api graphql -f query='query { … }'）";

// 文面に書いた引数のほかに、シェルや xargs が引数を足したり変えたりしない形。
function statedAsIs(words: string[], command: string): boolean {
  const parsed = parseSimpleCommands(command);
  const written = JSON.stringify(withoutRedirects(words));
  return "segments" in parsed && parsed.segments.some((segment) => JSON.stringify(segment) === written);
}

async function callViolation(words: string[], command: string, cwd: string, implement: boolean, world: World): Promise<string | undefined> {
  if (TEXT_COMMANDS.has(programOf(words[0] ?? ""))) return undefined;
  // for の do や env の後ろに置いた形も見る。
  const at = words.findIndex((word) => /^(gh|curl|wget)$/.test(programOf(word)));
  if (at < 0) return undefined;
  const name = programOf(words[at]!);
  const args = words.slice(at + 1);
  if (name === "curl" || name === "wget") {
    const targets = args.flatMap((arg) => API_URL.exec(arg)?.[1] ?? []);
    const refused = targets.some((target) => {
      const path = plainPath(target);
      if (path === "graphql" || (path === undefined && /graphql|%/i.test(target.split("?")[0]!))) return true;
      if (path !== undefined && !writesOutside(path, world)) return false;
      return !(name === "curl" ? curlReads(withoutRedirects(args)) : wgetReads(withoutRedirects(args)));
    });
    return refused ? REFUSED : undefined;
  }
  if (name !== "gh" || !args.includes("api")) return undefined;
  // gh は、指定を api の前にも書ける。
  const before = args.slice(0, args.indexOf("api"));
  const rest = [...(readApi(before).endpoint === "" ? before : []), ...args.slice(args.indexOf("api") + 1)];
  const call = readApi(rest);
  const path = plainPath(call.endpoint);
  if (path === "graphql") {
    const reads = call.endpoint === "graphql" && call.extra.length === 0 && statedAsIs(words, command) && !mutates(call);
    return reads ? undefined : GRAPHQL;
  }
  // コマンド置換は別のコマンドに分けて読むので、宛先が $ で終わるか、$ で始まる引数が残る。
  if (call.endpoint.endsWith("$") || call.extra.some((arg) => arg.startsWith("$"))) return UNREADABLE;
  if (!writes(call)) return undefined;
  if (implement) {
    const reply = reviewReply(rest);
    if (reply) return replyViolation(command, reply, cwd, world);
  }
  if (path === undefined) return UNREADABLE;
  return writesOutside(path, world) ? REFUSED : undefined;
}

export async function apiViolation(command: string, cwd: string, implement: boolean, world: World): Promise<string | undefined> {
  // 空白を挟まない {} は、コマンドのまとまりではなく引数の一部。
  const held = command
    .replace(/\{([^\s{}]*)\}/g, "\u0001$1\u0002")
    .replace(/('[^']*')|`([^`']*)`/g, (_, quoted: string | undefined, inner: string) => quoted ?? `$(${inner})`)
    // リダイレクトの & と | で文を分けると、後ろの指定が別の文になる。
    .replace(/('[^']*')|\d*>&(?:\d+|-)|&(?=>)|(?<=>)\|/g, (found, quoted: string | undefined) => quoted ?? (found.length > 1 ? " " : ""));
  for (const call of looseCommands(held)) {
    const words = call.map((word) => word.replaceAll("\u0001", "{").replaceAll("\u0002", "}"));
    const reason = await callViolation(words, command, cwd, implement, world);
    if (reason) return reason;
  }
  return undefined;
}
