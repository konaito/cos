import { resolve } from "node:path";
import { looseCommands, parseSimpleCommands, programOf, shellShape, TEXT_COMMANDS } from "./commands.ts";
import { publicLeak } from "./leaks.ts";
import { isTrusted, ownedName, pushableRepo, upstreamRepo } from "./owners.ts";
import type { Thread, World } from "./world.ts";

const ENDPOINT_PREFIX = /^(https:\/\/api\.github\.com\/|\/(?!\/))/i;
const API_URL = /api\.github\.com\.?(?::\d+)?\/(.*)$/is;
const REPLY = /^repos\/([\w-]+\/[\w.-]+)\/pulls\/\d+\/comments\/\d+\/replies$/;
const THREADS = /^repos\/([\w-]+\/[\w.-]+)\/(?:issues|pulls)(?=$|\/)/i;
const TALKING = /(^|\/)(comments|reviews|timeline|events|notifications|discussions|activity)(\/|$)/i;
const ACROSS = /^(issues|user\/issues|orgs\/[^/]+\/issues)(?=$|\/)/i;
const OWN_THREAD = /^repos\/([\w-]+\/[\w.-]+)\/(issues|pulls)\/(\d+)(?=$|\/)/i;
const OWN_LIST = /^repos\/([\w-]+\/[\w.-]+)\/(?:issues|pulls)$/i;
const CURL_THREADS = /^(search\/issues|notifications|repos\/[^/]+\/[^/]+\/(issues|pulls))(\/|$)/i;
const INDIRECT = /^(?:.*\/bin\/)?(sh|bash|zsh|dash|ksh|fish|eval|source|xargs|parallel)$/;
const SEGMENT = /^(?:[\w.@+~:,=-]|%20)+$/;
const REDIRECT = /^(\d*|&)(>>?|<)/;

type Field = { raw: boolean; key: string; value: string };
type ApiCall = { endpoint: string; method?: string; fields: Field[]; input: boolean; override: boolean; extra: string[]; others: string[]; unknown: string[] };

const VALUED: Record<string, string> = {
  "-X": "method", "--method": "method", "-f": "raw", "--raw-field": "raw", "-F": "field", "--field": "field", "--input": "input",
  "-H": "header", "--header": "header", "-q": "jq", "--jq": "jq", "-t": "template", "--template": "template", "-p": "preview", "--preview": "preview", "--cache": "cache", "--hostname": "hostname",
};
const SWITCHES = new Set(["-i", "--include", "--paginate", "--slurp", "--silent", "--verbose"]);

function withoutRedirects(words: string[]): string[] {
  return words.filter((word, i) => !REDIRECT.test(word) && !(i > 0 && /^(\d*|&)(>>?|<)$/.test(words[i - 1]!)));
}

function readApi(args: string[]): ApiCall {
  const call: ApiCall = { endpoint: "", fields: [], input: false, override: false, extra: [], others: [], unknown: [] };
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
      if (!SWITCHES.has(arg)) call.unknown.push(arg);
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

type Reply = { repo: string; path: string; body: Field };

export function reviewReply(args: string[]): Reply | undefined {
  const call = readApi(args);
  const repo = REPLY.exec(call.endpoint)?.[1];
  const [body, ...more] = call.fields;
  if (!repo || call.input || call.others.length > 0 || call.extra.length > 0 || (call.method !== undefined && call.method !== "POST")) return undefined;
  return body && body.key === "body" && more.length === 0 ? { repo, path: call.endpoint, body } : undefined;
}

async function replyViolation(command: string, { repo, path, body }: Reply, cwd: string, world: World): Promise<string | undefined> {
  const parsed = parseSimpleCommands(command);
  if ("unreadable" in parsed || parsed.segments.length !== 1) return "返事の投稿は、変数を使わない単独のコマンドで実行してください（形を直す: gh api repos/<持ち主>/<repo>/pulls/<番号>/comments/<ID>/replies -F body=@<本文のファイル>）";
  const facts = ownedName(repo, world.github) === undefined ? await upstreamRepo(repo, world) : await pushableRepo(repo, world);
  if (typeof facts === "string") return facts;
  const outsider = ownedName(repo, world.github) === undefined ? undefined : await outsiderViolation(path, world);
  if (outsider) return outsider;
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

const login = (entry: unknown) => (entry as { author?: unknown } | null)?.author as { login?: unknown } | undefined;

// 持ち主のリポジトリでも、持ち主でない人の文がある場所には API で書かない。読みには掛けない。
async function outsiderViolation(path: string, world: World): Promise<string | undefined> {
  const thread = OWN_THREAD.exec(path);
  if (thread) {
    const [, repo, group, number] = thread;
    const kind: Thread = group!.toLowerCase() === "pulls" ? "pr" : "issue";
    const found = await world.view(kind, repo!, number!, ["author", "comments", ...(kind === "pr" ? ["isCrossRepository", "reviews"] : [])]);
    const talk = [found, ...((found.comments ?? []) as unknown[]), ...((found.reviews ?? []) as unknown[])];
    const outside = found.isCrossRepository === true || talk.some((entry) => !isTrusted(login(entry), world.github));
    return outside ? `${repo}#${number} には、持ち主でない人が書いた文があります。API では書き込めません` : undefined;
  }
  const list = OWN_LIST.exec(path)?.[1];
  if (list) {
    const authors = [...(await world.authors("issue", list)), ...(await world.authors("pr", list))];
    return authors.every((author) => isTrusted({ login: author }, world.github)) ? undefined : `${list} には、持ち主でない人の issue か PR があります。API では作れません`;
  }
  return TALKING.test(path) || ACROSS.test(path) || /^search\/issues(\/|$)/i.test(path) ? "この宛先は持ち主でない人の文が混ざるので、API では書き込めません" : undefined;
}

// gh と curl は宛先をほぼ書いたまま送る。大文字、//、.、..、% などを GitHub がどう読むかは確かめられないので、
// 書き込みの宛先は、この形のものだけを判定する。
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
const DATA = ["data", "data-urlencode", "data-binary", "data-raw", "data-ascii", "json"];
const CURL_LONG_VALUED = new Set([...Object.values(CURL_VALUED), ...DATA, "retry"].map((name) => `--${name}`));
const SHORT = new RegExp(`^-([${CURL_SWITCHES}G]*)(?:([${Object.keys(CURL_VALUED).join("")}])(.*))?$`, "s");

// 知っている指定だけでできた形を判定する。curl は長い指定を省いて書け、設定ファイルからも指定を足せるため。
function curlCall(args: string[]): { writes: boolean; urls: string[] } | undefined {
  let get = false;
  let data = false;
  let changes = false;
  const urls: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) {
      urls.push(arg);
      continue;
    }
    if (CURL_LONG_SWITCHES.has(arg)) continue;
    const method = /^(?:-[sSLfivIk]*X|--request=?)(.*)$/.exec(arg);
    if (method) {
      if (!/^(GET|HEAD)$/i.test(method[1] || (args[++i] ?? ""))) changes = true;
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
    } else return undefined;
    if (name === "header" && /^\s*(@|x-http-method-override\s*:)/i.test(value)) changes = true;
    if (DATA.includes(name)) data = true;
  }
  return { writes: changes || (data && !get), urls };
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
const GRAPHQL = "gh api graphql は使えません（query も mutation も）。読むときは gh issue view、gh pr view か、REST の gh api repos/… を使ってください（形を直す）";
const SHAPE = "gh api と curl は、値を単引用符で囲み、引用符の外に * ? [ { $ ~ ( ) # \\ などを書かず、xargs、eval、sh -c を通さずに、そのまま打ってください（形を直す: 引用符で囲む）";
const UNKNOWN = "gh api と curl は、知っている指定と1つの宛先だけで書いてください（形を直す）";

const namesGraphql = (word: string) => /graphql/i.test(word.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))));

// gh が動かすサブコマンド。展開する文字があると、api かどうかが文面から分からない。
const subcommand = (args: string[]) => args.find((arg, i) => !arg.startsWith("-") && !/^(-R|--repo)$/.test(args[i - 1] ?? ""));

type Shape = ReturnType<typeof shellShape>;
const asWritten = ({ rewritable, words }: Shape) => !rewritable && !words.some((word) => INDIRECT.test(word));

function fetchViolation(name: string, args: string[], shape: Shape, world: World): string | undefined {
  if (shape.globs) return SHAPE;
  const clean = withoutRedirects(args);
  const targets = clean.flatMap((arg) => API_URL.exec(arg)?.[1] ?? []);
  if (targets.length === 0) return undefined;
  if (!asWritten(shape)) return SHAPE;
  if (targets.some((target) => namesGraphql(target.split("?")[0]!))) return GRAPHQL;
  if (name === "wget") return wgetReads(clean) ? undefined : UNKNOWN;
  const call = curlCall(clean);
  if (!call) return `${UNKNOWN}。${REFUSED}`;
  if (!call.writes) return undefined;
  if (!call.urls.every((url) => API_URL.test(url))) return `${UNKNOWN}。${REFUSED}`;
  for (const target of targets) {
    const path = plainPath(target);
    if (path === undefined) return UNREADABLE;
    if (writesOutside(path, world)) return REFUSED;
    if (CURL_THREADS.test(path)) return "issue と PR には curl で書き込めません。gh issue comment か gh pr comment を使ってください";
  }
  return undefined;
}

async function callViolation(words: string[], shape: Shape, command: string, cwd: string, implement: boolean, world: World): Promise<string | undefined> {
  if (TEXT_COMMANDS.has(programOf(words[0] ?? ""))) return undefined;
  // for の do や env の後ろに置いた形も見る。
  const at = words.findIndex((word) => /^(gh|curl|wget)$/.test(programOf(word)));
  if (at < 0) return undefined;
  const name = programOf(words[at]!);
  const args = words.slice(at + 1);
  if (name !== "gh") return fetchViolation(name, args, shape, world);
  if (/[*?[{$`~\\]/.test(subcommand(args) ?? "")) return SHAPE;
  const start = args.indexOf("api");
  // gh は、指定を api の前にも書ける。
  const before = args.slice(0, start);
  if (start < 0 || readApi(before).endpoint !== "") return undefined;
  if (!asWritten(shape)) return SHAPE;
  const rest = [...before, ...args.slice(start + 1)];
  if (withoutRedirects(rest).some(namesGraphql)) return GRAPHQL;
  const call = readApi(rest);
  if (call.unknown.length > 0 || call.extra.length > 0) return call.override || writes(call) ? `${UNKNOWN}。${REFUSED}` : UNKNOWN;
  if (!writes(call)) return undefined;
  if (implement) {
    const reply = reviewReply(rest);
    if (reply) return replyViolation(command, reply, cwd, world);
  }
  const path = plainPath(call.endpoint);
  if (path === undefined || call.others.includes("--hostname")) return UNREADABLE;
  return writesOutside(path, world) ? REFUSED : outsiderViolation(path, world);
}

export async function apiViolation(command: string, cwd: string, implement: boolean, world: World): Promise<string | undefined> {
  const shape = shellShape(command);
  // 空白を挟まない {} は、コマンドのまとまりではなく引数の一部。
  const held = command
    .replace(/\{([^\s{}]*)\}/g, "\u0001$1\u0002")
    .replace(/(\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*")|`([^`]*)`/g, (_, quoted: string | undefined, inner: string) => quoted ?? `$(${inner})`)
    // リダイレクトの & と | で文を分けると、後ろの指定が別の文になる。
    .replace(/(\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*")|\d*>&(?:\d+|-)|&(?=>)|(?<=>)\|/g, (found, quoted: string | undefined) => quoted ?? (found.length > 1 ? " " : ""));
  for (const call of looseCommands(held)) {
    const words = call.map((word) => word.replaceAll("\u0001", "{").replaceAll("\u0002", "}"));
    const reason = await callViolation(words, shape, command, cwd, implement, world);
    if (reason) return reason;
  }
  return undefined;
}
