import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { ENTRANCE_AGENT } from "../shared/protocol.ts";
import type { Policy } from "./access.ts";
import { looseCommands } from "./commands.ts";
import type { Github } from "./config.ts";
import { commandOf, refuseFixable } from "./hooks.ts";
import { candidateDirs } from "./paths.ts";
import { writeViolation } from "./readonly.ts";
import { releaseKind } from "./releaseguard.ts";
import { lookRepo } from "./repolookup.ts";
import { run, type Visibility } from "./world.ts";

const REPO_CREATE_ENDPOINT = /(^|[\s"'/])(user\/repos|orgs\/[^\s/"']+\/repos)(?=$|[\s"'?])/;
const PUBLIC_FIELD = /visibility["']?\s*[=:]\s*["']?(public|internal)|private["']?\s*[=:]\s*["']?false/i;

function statements(command: string): string[] {
  return command
    .split(/&&|\|\||\n/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

// 読むコマンドだけの文は、語を含んでいても何も作らず、何も送らない。
const onlyReads = (command: string) => writeViolation(command) === undefined;

export const publicRepoViolation = (command: string): string | undefined => (onlyReads(command) ? undefined : publicRepoWords(command));

// 実行する直前の引数は、引用を解いた後なので、文として読み直さずに語だけを見る。
export function publicRepoWords(command: string): string | undefined {
  for (const part of statements(command)) {
    if (/\bgh\s+repo\s+create\b/.test(part)) {
      if (/--(public|internal)\b/.test(part)) return "gh repo create に --public か --internal が付いています";
      if (!/--private\b/.test(part)) return "gh repo create に --private がありません（形を直す: --private を付ける）";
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
  if (onlyReads(command)) return [];
  return statements(command).filter((part) => /\bgit\b[^|;]*\bpush\b/.test(part) || /\bgh\s+repo\s+sync\b/.test(part));
}

type VisibilityLookup = (repo: string) => Promise<Visibility>;
type RemoteLookup = (dir: string) => Promise<string>;

const visibilityBy = (exec: typeof run): VisibilityLookup => async (repo) => {
  const found = await lookRepo(exec, repo);
  if ("facts" in found) return found.facts?.visibility ?? "MISSING";
  throw new Error(await found.explain());
};

const remotesBy = (exec: typeof run): RemoteLookup => async (dir) => {
  const { out, code } = await exec(["git", "-C", dir, "remote", "-v"]);
  return code === 0 ? out : "";
};

export async function publicPushViolation(
  command: string,
  cwd: string,
  visibility: VisibilityLookup = visibilityBy(run),
  remotes: RemoteLookup = remotesBy(run),
  ownRepos: string[] = [],
): Promise<string | undefined> {
  const pushes = pushesIn(command);
  if (pushes.length === 0) return undefined;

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
      return `push 先の ${repo} の公開範囲を確認できませんでした。public とみなして止めます。${error instanceof Error ? error.message : String(error)}`;
    }
    if (found === "PUBLIC" || found === "INTERNAL") return `push 先の ${repo} は ${found} のリポジトリです`;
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

export function denyPublicRepo(policy: Policy, { ownRepos }: Github, exec: typeof run = run): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash") return {};
    const command = commandOf(input.tool_input);
    // 入口の CoS の、画面の許可が要る操作は、guardRelease が決める。ここで断ると、持ち主が押しても通らない。
    if (input.agent_type === ENTRANCE_AGENT && releaseKind("Bash", input.tool_input)) return {};
    // 実装する bot の push は、宛先と中身を authority.ts の hook が見る。
    const reason =
      publicRepoViolation(command) ??
      apiWrites(command, ownRepos) ??
      (policy.is(input.agent_type, "implement") ? undefined : await publicPushViolation(command, input.cwd, visibilityBy(exec), remotesBy(exec), ownRepos));
    if (!reason) return {};
    return refuseFixable(`${reason}。bot が作れるのは private のリポジトリだけで、public のリポジトリへ push できるのは実装の bot だけです`);
  };
}
