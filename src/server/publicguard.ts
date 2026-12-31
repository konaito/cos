import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { homedir } from "node:os";
import { ENTRANCE_AGENT } from "../shared/protocol.ts";
import type { Policy } from "./access.ts";
import { looseCommands, programOf, withoutTextHeredocs } from "./commands.ts";
import type { Github } from "./config.ts";
import { commandOf, refuseFinal } from "./hooks.ts";
import { operands } from "./ghargs.ts";
import { candidateDirs } from "./paths.ts";
import { commandsOf, GITHUB_URL, pushesOf } from "./pushes.ts";
import { writeViolation } from "./readonly.ts";
import { releaseKind } from "./releaseguard.ts";
import { run, type Visibility } from "./world.ts";

const REPO_CREATE_ENDPOINT = /(^|[\s"'/])(user\/repos|orgs\/[^\s/"']+\/repos)(?=$|[\s"'?])/;
const PUBLIC_FIELD = /visibility["']?\s*[=:]\s*["']?(public|internal)|private["']?\s*[=:]\s*["']?false/i;

function statements(command: string): string[] {
  return command
    .split(/&&|\|\||\n/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function publicRepoViolation(command: string): string | undefined {
  // 読むコマンドの一覧にある形は、書いてある文字列を実行しない。
  if (writeViolation(command) === undefined) return undefined;
  for (const part of statements(command)) {
    if (/\bgh\s+repo\s+(create|new)\b/.test(part)) {
      if (/--(public|internal)\b/.test(part)) return "gh repo create に --public か --internal が付いています";
      if (!/--private\b/.test(part)) return "gh repo create に --private がありません";
    }
    if (/\bgh\s+repo\s+edit\b/.test(part)) {
      const visibility = /--visibility[=\s]+["']?(\w+)/.exec(part);
      if (visibility && visibility[1] !== "private") return `gh repo edit が公開範囲を ${visibility[1]} に変えようとしています`;
    }
    if (/\bgh\s+gist\s+create\b/.test(part) && /(--public\b|\s-p\b)/.test(part)) {
      return "gh gist create に --public が付いています";
    }
    const callsApi = /\bgh\s+api\b/.test(part) || /api\.github\.com/.test(part);
    if (callsApi) {
      if (PUBLIC_FIELD.test(part)) return "GitHub の API で公開範囲を public にしようとしています";
      if (REPO_CREATE_ENDPOINT.test(part) && !/private["']?\s*[=:]\s*["']?true/i.test(part)) {
        const reads = /\bgh\s+api\b/.test(part) && !/(-X|--method)\s+(POST|PUT|PATCH)\b/i.test(part) && !/\s(-f|-F|--field|--raw-field|--input)\b/.test(part);
        if (!reads) return "GitHub の API でリポジトリを作ろうとしていますが、private=true がありません";
      }
    }
  }
  return undefined;
}

const GITHUB_REPO = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?=$|[\s"'/])/g;

function pushesIn(command: string): string[] {
  return statements(command).filter((part) => /\bgit\b[^|;]*\bpush\b/.test(part) || /\bgh\s+repo\s+sync\b/.test(part));
}

type VisibilityLookup = (repo: string) => Promise<Visibility>;
type RemoteLookup = (dir: string) => Promise<string>;

const ghVisibility: VisibilityLookup = async (repo) => {
  const { out, err, code } = await run(["gh", "repo", "view", repo, "--json", "visibility", "--jq", ".visibility"]);
  if (code === 0) return out.trim() as Visibility;
  if (/Could not resolve to a Repository/i.test(err)) return "MISSING";
  throw new Error(`gh repo view ${repo} が失敗しました: ${err.trim().slice(0, 200)}`);
};

export const gitRemotes: RemoteLookup = async (dir) => {
  const { out, code } = await run(["git", "-C", dir, "remote", "-v"]);
  return code === 0 ? out : "";
};

export async function publicPushViolation(
  command: string,
  cwd: string,
  visibility: VisibilityLookup = ghVisibility,
  remotes: RemoteLookup = gitRemotes,
  ownRepos: string[] = [],
): Promise<string | undefined> {
  const syncs = await syncViolation(command, visibility, ownRepos);
  if (syncs) return syncs;
  // 解析で決めた宛先の検査に足して、文字列での検査も残す。解析が push を読まない形を、ここで止める。
  const read = pushesOf(withoutTextHeredocs(command), cwd, homedir());
  if (typeof read === "string") return read;
  const pushes = pushesIn(command);
  if (pushes.length === 0 && read.length === 0) return undefined;

  for (const { dir, remote } of read) {
    const reason = await targetViolation(dir, remote, visibility, remotes, ownRepos);
    if (reason) return reason;
  }

  const sources = [...pushes];
  for (const dir of candidateDirs(command, cwd)) sources.push(await remotes(dir));

  const repos = new Set<string>();
  for (const source of sources) {
    for (const match of source.matchAll(GITHUB_REPO)) repos.add(`${match[1]}/${match[2]}`);
  }
  for (const repo of repos) {
    if (ownRepos.includes(repo.toLowerCase())) return `push 先の ${repo} は、bot の定義とサーバーのコードがあるリポジトリです`;
    let found: Visibility;
    try {
      found = await visibility(repo);
    } catch (error) {
      return `push 先の ${repo} の公開範囲を確認できませんでした（${String(error)}）`;
    }
    if (found === "PUBLIC" || found === "INTERNAL") return `push 先の ${repo} は ${found} のリポジトリです`;
  }
  return undefined;
}

// private だと確かめられたリポジトリだけを通す。
async function closedViolation(label: string, repo: string, visibility: VisibilityLookup, ownRepos: string[]): Promise<string | undefined> {
  if (ownRepos.includes(repo.toLowerCase())) return `${label}の ${repo} は、bot の定義とサーバーのコードがあるリポジトリです`;
  try {
    const found = await visibility(repo);
    if (found === "PRIVATE") return undefined;
    return found === "MISSING" ? `${label}の ${repo} が GitHub に見つからず、公開範囲を確認できませんでした` : `${label}の ${repo} は ${found} のリポジトリです`;
  } catch (error) {
    return `${label}の ${repo} の公開範囲を確認できませんでした（${String(error)}）`;
  }
}

async function targetViolation(dir: string, remote: string, visibility: VisibilityLookup, remotes: RemoteLookup, ownRepos: string[]): Promise<string | undefined> {
  const direct = GITHUB_URL.exec(remote)?.[1];
  if (direct) return closedViolation("push 先", direct, visibility, ownRepos);
  const lines = (await remotes(dir)).split("\n").map((line) => line.split(/\s+/));
  const urls = lines.filter(([name, url, kind]) => url && kind === "(push)" && (remote === "" || name === remote)).map(([, url]) => url!);
  if (urls.length === 0) return `push 先を確認できません。${dir} の remote の名前（origin など）を、変数を使わずに書いてください`;
  for (const url of urls) {
    const repo = GITHUB_URL.exec(url)?.[1];
    if (!repo) return `push 先の ${url} は、公開範囲を確認できる GitHub のリポジトリではありません`;
    const reason = await closedViolation("push 先", repo, visibility, ownRepos);
    if (reason) return reason;
  }
  return undefined;
}

// gh repo sync に宛先を書くと、そのリポジトリのブランチが書き換わる。
async function syncViolation(command: string, visibility: VisibilityLookup, ownRepos: string[]): Promise<string | undefined> {
  for (const { words: [path = "", ...args] } of commandsOf(withoutTextHeredocs(command))) {
    if (programOf(path) !== "gh") continue;
    const [group, verb, target] = operands(args.filter((arg, i) => !/^(-b|--branch|-s|--source)$/.test(args[i - 1] ?? "") && !/^(-b|--branch|-s|--source)$/.test(arg)));
    if (group !== "repo" || verb !== "sync" || target === undefined) continue;
    if (!/^[\w.-]+\/[\w.-]+$/.test(target)) return "gh repo sync の宛先は <owner>/<repo> の形で書いてください";
    const reason = await closedViolation("同期先", target, visibility, ownRepos);
    if (reason) return reason;
  }
  return undefined;
}

// push を通さずに、API でファイルやブランチを書き換える形。
function apiWrites(command: string, ownRepos: string[]): string | undefined {
  const calls = looseCommands(command).filter(([name = "", ...args]) => (/(^|\/)gh$/.test(name) && args.includes("api")) || /(^|\/)curl$/.test(name));
  for (const call of calls) {
    const text = call.join(" ").toLowerCase();
    const repo = ownRepos.find((own) => text.includes(`repos/${own}/`));
    if (repo && /\s(-x|--method|-f|-F|--field|--raw-field|--input|-d|--data\S*|-t)(\s|=)/i.test(text) && !/(-x|--method)[ =]?get\b/.test(text)) return `${repo} は bot の定義とサーバーのコードがあるリポジトリです。API では書き換えられません`;
  }
  return undefined;
}

type Option = [name: string, value: string | undefined];

// 短いフラグは束ねて書け、値を後ろに付けられる。
function options(args: string[], valued: ReadonlySet<string>): { options: Option[]; rest: string[] } {
  const found: { options: Option[]; rest: string[] } = { options: [], rest: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith("--")) {
      const at = arg.indexOf("=");
      const name = at < 0 ? arg : arg.slice(0, at);
      found.options.push([name, at >= 0 ? arg.slice(at + 1) : valued.has(name) ? args[++i] : undefined]);
    } else if (arg.length > 1 && arg.startsWith("-")) {
      for (let j = 1; j < arg.length; j++) {
        const name = `-${arg[j]}`;
        if (!valued.has(name)) {
          found.options.push([name, undefined]);
          continue;
        }
        found.options.push([name, arg.slice(j + 1).replace(/^=/, "") || args[++i]]);
        break;
      }
    } else found.rest.push(arg);
  }
  return found;
}

const GH_API_VALUES = new Set(["-X", "--method", "-f", "--raw-field", "-F", "--field", "--input", "-H", "--header", "-q", "--jq", "-t", "--template", "-p", "--preview", "--cache", "--hostname"]);
const CURL_DATA = ["-d", "--data", "--data-raw", "--data-binary", "--data-ascii", "--data-urlencode", "--json"];
const CURL_UPLOADS = ["-F", "--form", "--form-string", "-T", "--upload-file"];
const CURL_VALUES = new Set([...CURL_DATA, ...CURL_UPLOADS, "-X", "--request", "--url", "--output", "--header", "--user", "--user-agent", "--referer", "--cookie", "--cookie-jar", "--config", "--write-out", "--max-time", "--connect-timeout", "--retry", "--proxy", "--cert", "--key", "--cacert", "-o", "-H", "-u", "-A", "-e", "-b", "-c", "-K", "-w", "-m", "-x", "-E", "-r", "-C", "-y", "-Y", "-z", "-D", "-Q", "-t", "-U", "-P"]);
const API_HOST = /^(?:https?:\/\/)?(?:[^/@]*@)?(?:api|uploads)\.github\.com\.?(?::\d+)?(?=$|[/?#])/i;

// 書き込み先のリポジトリ。無い先（repo でない API）は空、読み取れない先は理由。
function apiTarget(endpoint: string, queries: (string | undefined)[]): { repo?: string } | string {
  const path = endpoint.replace(API_HOST, "").replace(/^\/+/, "");
  if (/[$`%]|\.\./.test(path)) return "書き込み先を読み取れません。リクエスト先は変数を使わずに書いてください";
  const repo = /^repos\/([\w.-]+\/[\w.-]+)(?=$|[/?#])/i.exec(path)?.[1];
  if (repo) return { repo };
  if (/^(repos|repositories)\b|[{}]/i.test(path)) return "書き込み先のリポジトリを読み取れません。repos/<owner>/<repo> の形で書いてください";
  if (!/^graphql\b/i.test(path)) return {};
  const readable = queries.length > 0 && queries.every((query) => query !== undefined && !/^\s*[$@`]|\bmutation\b/i.test(query));
  return readable ? {} : "GraphQL の書き込みは、書き込み先を確認できません";
}

function ghApiTargets(args: string[]): ({ repo?: string } | string)[] {
  const parsed = options(args, GH_API_VALUES);
  const [group, endpoint] = parsed.rest;
  if (group !== "api") return [];
  const values = (...names: string[]) => parsed.options.filter(([name]) => names.includes(name)).map(([, value]) => value);
  const method = values("-X", "--method").at(-1);
  const fields = values("-f", "--raw-field", "-F", "--field");
  const input = values("--input").length > 0;
  if (method === undefined ? fields.length === 0 && !input : /^(GET|HEAD)$/i.test(method)) return [];
  if (endpoint === undefined) return ["書き込み先がありません"];
  const queries = input ? [undefined] : fields.filter((field) => field?.startsWith("query=")).map((field) => field!.slice(6));
  return [apiTarget(endpoint, queries)];
}

function curlTargets(args: string[], command: string): ({ repo?: string } | string)[] {
  const parsed = options(args, CURL_VALUES);
  const values = (names: string[]) => parsed.options.filter(([name]) => names.includes(name)).map(([, value]) => value);
  const method = values(["-X", "--request"]).at(-1);
  const data = values(CURL_DATA);
  const sends = data.length > 0 && values(["-G", "--get"]).length === 0;
  const writes = method === undefined ? sends || values(CURL_UPLOADS).length > 0 : !/^(GET|HEAD)$/i.test(method);
  if (!writes) return [];
  const urls = [...parsed.rest, ...values(["--url"]).map((url) => url ?? "")];
  return urls.flatMap((url) => {
    if (API_HOST.test(url)) return [apiTarget(url, data)];
    return /[$`]/.test(url) && /github|gh auth/i.test(command) ? ["書き込み先の URL を読み取れません。変数を使わずに書いてください"] : [];
  });
}

// API での書き込みは中身を検査できないので、private だと確かめられたリポジトリにだけ通す。
async function publicApiViolation(command: string, visibility: VisibilityLookup, ownRepos: string[]): Promise<string | undefined> {
  const text = withoutTextHeredocs(command);
  for (const { words: [path = "", ...args] } of commandsOf(text)) {
    const name = programOf(path);
    const targets = name === "gh" ? ghApiTargets(args) : name === "curl" ? curlTargets(args, text) : [];
    for (const target of targets) {
      if (typeof target === "string") return target;
      const reason = target.repo && (await closedViolation("API の書き込み先", target.repo, visibility, ownRepos));
      if (reason) return reason;
    }
  }
  return undefined;
}

export function denyPublicRepo(policy: Policy, { ownRepos }: Github, visibility = ghVisibility, remotes = gitRemotes): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash") return {};
    const command = commandOf(input.tool_input);
    // 入口の CoS の、画面の許可が要る操作は、guardRelease が決める。ここで断ると、持ち主が押しても通らない。
    if (input.agent_type === ENTRANCE_AGENT && releaseKind("Bash", input.tool_input)) return {};
    // 実装する bot の push は、宛先と中身を authority.ts の hook が見る。
    const reason =
      publicRepoViolation(command) ??
      apiWrites(command, ownRepos) ??
      (await publicApiViolation(command, visibility, ownRepos)) ??
      (policy.is(input.agent_type, "implement")
        ? await syncViolation(command, visibility, ownRepos)
        : await publicPushViolation(command, input.cwd, visibility, remotes, ownRepos));
    if (!reason) return {};
    return refuseFinal(`${reason}。bot が作れるのは private のリポジトリだけで、public のリポジトリへ push できるのは実装の bot だけです`);
  };
}
