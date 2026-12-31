import { resolve } from "node:path";
import { looseCommands, parseSimpleCommands, programOf, TEXT_COMMANDS } from "./commands.ts";
import { publicLeak } from "./leaks.ts";
import { ownedName, pushableRepo, upstreamRepo } from "./owners.ts";
import type { World } from "./world.ts";

const API_HOST = /^https:\/\/api\.github\.com(?=\/|$)/i;
const REPLY = /^repos\/([\w-]+\/[\w.-]+)\/pulls\/\d+\/comments\/\d+\/replies$/;
const THREADS = /^repos\/([\w-]+\/[\w.-]+)\/(?:issues|pulls)(?=$|[/?])/;
const TALKING = /(^|\/)(comments|reviews|timeline|events|notifications|discussions|activity)(\/|$|\?)/;
const ACROSS = /^(issues|user\/issues|orgs\/[^/]+\/issues)(?=$|[/?])/;
const ENDPOINT = /^\/?(repos|search|graphql|notifications|events|users|orgs|networks|issues|user)(\/|$|\?)/;

type Field = { raw: boolean; key: string; value: string };
type ApiCall = { endpoint: string; method?: string; fields: Field[]; input: boolean; others: string[] };

const VALUED: Record<string, string> = {
  "-X": "method", "--method": "method", "-f": "raw", "--raw-field": "raw", "-F": "field", "--field": "field", "--input": "input",
  "-H": "header", "--header": "header", "-q": "jq", "--jq": "jq", "-t": "template", "--template": "template", "-p": "preview", "--preview": "preview", "--cache": "cache", "--hostname": "hostname",
};

function readApi(args: string[]): ApiCall {
  const call: ApiCall = { endpoint: "", fields: [], input: false, others: [] };
  for (let i = 0; i < args.length; i++) {
    // 値を取らない -i は、後ろの指定とつなげて書ける。
    const arg = args[i]!.replace(/^-i+(?=.)/, "-");
    if (!arg.startsWith("-")) {
      const path = arg.replace(API_HOST, "");
      if (call.endpoint === "" && ENDPOINT.test(path)) call.endpoint = path.replace(/^\//, "");
      else call.others.push(arg);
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
    const value = at > 0 ? arg.slice(at + 1) : joined ? arg.slice(2) : (args[++i] ?? "");
    if (kind === "method") call.method = value.toUpperCase();
    else if (kind === "input") call.input = true;
    else if (kind === "raw" || kind === "field") {
      const equals = value.indexOf("=");
      call.fields.push({ raw: kind === "raw", key: equals < 0 ? value : value.slice(0, equals), value: equals < 0 ? "" : value.slice(equals + 1) });
    } else if (kind !== "jq") call.others.push(name);
  }
  return call;
}

const writes = ({ method, fields, input }: ApiCall) => (method === undefined ? fields.length > 0 || input : method !== "GET" && method !== "HEAD");

// 読むだけだと文面から分かる query だけを読みとする。
function mutates({ fields, input }: ApiCall): boolean {
  const query = fields.find((field) => field.key === "query");
  if (input || !query) return true;
  const text = query.value.trim();
  if (!query.raw && text.startsWith("@")) return true;
  return !/^(\{|query\b|fragment\b|#)/.test(text) || /\bmutation\b/.test(text);
}

type Reply = { repo: string; body: Field };

export function reviewReply(args: string[]): Reply | undefined {
  const call = readApi(args);
  const repo = REPLY.exec(call.endpoint)?.[1];
  const [body, ...more] = call.fields;
  if (!repo || call.input || call.others.length > 0 || (call.method !== undefined && call.method !== "POST")) return undefined;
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

function writesOutside(endpoint: string, world: World): boolean {
  const target = /^repos\/([^/?]*(?:\/[^/?]*)?)/.exec(endpoint)?.[1];
  if (target !== undefined && /[$`{*]/.test(target)) return true;
  const thread = THREADS.exec(endpoint);
  if (thread) return ownedName(thread[1]!, world.github) === undefined;
  const repo = /^repos\/([\w-]+\/[\w.-]+)\//.exec(endpoint)?.[1];
  if (TALKING.test(endpoint)) return repo === undefined || ownedName(repo, world.github) === undefined;
  return ACROSS.test(endpoint);
}

const HTTP_BODY = /^(--data|--json|--form|--upload-file|--post-data|--post-file|--body-data|--body-file)|^-[a-zA-Z]*[dFT]/;

function httpWrites(args: string[]): boolean {
  const method = args.map((arg, i) => /^(?:-[a-zA-Z]*X|--request=?|--method=?)(.*)$/.exec(arg)).map((found, i) => (found ? found[1] || args[i + 1] : undefined)).find((value) => value !== undefined);
  if (method !== undefined) return !/^(GET|HEAD)$/i.test(method);
  return args.some((arg) => HTTP_BODY.test(arg)) && !args.some((arg) => arg === "--get" || /^-[a-zA-Z]*G/.test(arg));
}

const REFUSED = "ほかの人のリポジトリの issue と PR に API で書けるのは、実装の bot がするレビューのコメントへの返事だけです";

async function callViolation(words: string[], command: string, cwd: string, implement: boolean, world: World): Promise<string | undefined> {
  if (TEXT_COMMANDS.has(programOf(words[0] ?? ""))) return undefined;
  // for の do や env の後ろに置いた形も見る。
  const at = words.findIndex((word) => /^(gh|curl|wget)$/.test(programOf(word)));
  if (at < 0) return undefined;
  const name = programOf(words[at]!);
  const args = words.slice(at + 1);
  if (name === "curl" || name === "wget") {
    const target = args.find((arg) => /api\.github\.com\//i.test(arg))?.replace(/^.*?api\.github\.com\//i, "");
    if (target === undefined || !httpWrites(args)) return undefined;
    return /^graphql/.test(target) || writesOutside(target, world) ? REFUSED : undefined;
  }
  if (name !== "gh" || !args.includes("api")) return undefined;
  const rest = args.slice(args.indexOf("api") + 1);
  const call = readApi(rest);
  if (call.endpoint === "graphql") return mutates(call) ? "gh api graphql は、読むだけの query を書いた形にしてください。書き込み（mutation）はできません" : undefined;
  if (!writes(call)) return undefined;
  if (implement) {
    const reply = reviewReply(rest);
    if (reply) return replyViolation(command, reply, cwd, world);
  }
  const unread = call.endpoint === "" && call.others.some((arg) => /[$`]/.test(arg));
  return unread || writesOutside(call.endpoint, world) ? REFUSED : undefined;
}

export async function apiViolation(command: string, cwd: string, implement: boolean, world: World): Promise<string | undefined> {
  for (const call of looseCommands(command)) {
    const reason = await callViolation(call, command, cwd, implement, world);
    if (reason) return reason;
  }
  return undefined;
}
