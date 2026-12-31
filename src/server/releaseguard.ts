import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { REMOVE_BOT_TOOL } from "../shared/protocol.ts";
import { looseCommands, programOf, withoutTextHeredocs } from "./commands.ts";
import { denyFinal } from "./hooks.ts";
import type { Permits } from "./permits.ts";

// 公開、削除、本番反映。持ち主が頼んだかは文からは確かに決められないので、どれも持ち主が画面で1回押すまで止める。
// コマンドの形で見る。スクリプトの中や変数に隠した形は見えない。

const PUBLIC_FIELD = /visibility["']?\s*[=:]\s*["']?(public|internal)|private["']?\s*[=:]\s*["']?false/i;
const REPO_CREATE_ENDPOINT = /(^|\/|\s)(user\/repos|orgs\/[^\s/]+\/repos)($|\?)/;
// 削除の言葉を持つ、外のサービスの CLI。
const SERVICE_CLIS = new Set(["wrangler", "vercel", "netlify", "fly", "flyctl", "heroku", "supabase", "firebase", "gcloud", "az", "aws", "gsutil", "kubectl", "terraform", "pulumi", "stripe", "gog", "rclone", "railway", "doctl", "neonctl", "pscale", "turso", "cdk", "sam", "serverless", "sls", "helm"]);
const DELETES = /^(delete|destroy|remove|purge|trash|rm|rb|uninstall|deletefile)$|(:|-)(delete|destroy)$|^(delete|destroy)(:|-)|:(rm|remove)$/i;

const PUBLIC = "public への公開";
const DELETE = "外のサービスやリポジトリのデータの削除";
const DEPLOY = "本番へのデプロイ";

// 名前の終わりが dry、dry-run の物は、試し実行。途中にあるだけ（dry-run の後に本番など）なら数えない。
const rehearses = (name: string) => /[:._-]dry([-_]?run)?(\.(sh|ts|js|mjs|py))?$/i.test(name);

// npx などで呼んだ形を、中のコマンドにする。
function unrun(words: string[]): string[] {
  const [first = "", second = "", ...rest] = words;
  const name = programOf(first);
  if (name === "npx" || name === "bunx") {
    const args = words.slice(1);
    const at = args.findIndex((arg) => !arg.startsWith("-"));
    return at < 0 ? [] : unrun(args.slice(at));
  }
  if ((name === "pnpm" || name === "yarn" || name === "npm") && (second === "exec" || second === "dlx")) return unrun(rest.filter((arg) => arg !== "--"));
  if (name === "bun" && second === "x") return unrun(rest);
  return words;
}

const has = (args: string[], pattern: RegExp) => args.some((arg) => pattern.test(arg));
const methodOf = (args: string[]) => args.flatMap((arg, i) => (arg === "-X" || arg === "--method" || arg === "--request" ? [args[i + 1] ?? ""] : /^(-X|--method=|--request=)(.+)$/.exec(arg)?.[2] ?? [])).at(-1)?.toUpperCase();

function gh(args: string[]): string | undefined {
  const rest = args.filter((arg, i) => arg !== "-R" && arg !== "--repo" && args[i - 1] !== "-R" && args[i - 1] !== "--repo");
  const [group = "", verb = ""] = rest;
  if (group === "repo" && verb === "create") return has(rest, /^--(public|internal)(=true)?$/) ? PUBLIC : undefined;
  if (group === "repo" && verb === "edit") {
    const value = rest.flatMap((arg, i) => (arg === "--visibility" ? [rest[i + 1] ?? ""] : arg.startsWith("--visibility=") ? [arg.slice(13)] : []))[0];
    return value !== undefined && value !== "private" ? PUBLIC : undefined;
  }
  if (group === "workflow" && verb === "run") return has(rest.slice(2), /deploy|release|prod/i) ? DEPLOY : undefined;
  if (group === "api") {
    const text = rest.join(" ");
    const method = methodOf(rest);
    if (method === "DELETE" || /\b(delete|remove)[A-Z]\w*\s*\(/.test(text)) return DELETE;
    const writes = method ? method !== "GET" : has(rest, /^(-f|-F|--field|--raw-field|--input)(=|$)/);
    if (writes && PUBLIC_FIELD.test(text)) return PUBLIC;
    if (writes && rest.some((arg) => REPO_CREATE_ENDPOINT.test(arg)) && !/private["']?\s*[=:]\s*["']?true/i.test(text)) return PUBLIC;
    return undefined;
  }
  if (group === "alias" || group === "config") return undefined;
  return /^(delete|delete-asset|item-delete|field-delete)$/.test(verb) || (group === "repo" && verb === "deploy-key" && rest[2] === "delete") ? DELETE : undefined;
}

function gitPush(args: string[]): string | undefined {
  let at = 0;
  while (args[at]?.startsWith("-")) at += args[at] === "-C" || args[at] === "-c" ? 2 : 1;
  if (args[at] !== "push") return undefined;
  const rest = args.slice(at + 1);
  if (has(rest, /^(-n|--dry-run)$/)) return undefined;
  if (has(rest, /^(--delete|--mirror|--prune|-[a-zA-Z]*d[a-zA-Z]*)$/) || has(rest, /^\+?:./)) return DELETE;
  return rest.filter((arg) => !arg.startsWith("-"))[0] === "heroku" ? DEPLOY : undefined;
}

function curl(args: string[]): string | undefined {
  const urls = args.filter((arg) => /^(https?:\/\/|(localhost|127\.0\.0\.1)([:/]|$))/i.test(arg));
  // 手元の開発のサーバーへの要求は通す。
  if (urls.length > 0 && urls.every((url) => /^(https?:\/\/)?(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)([:/]|$)/i.test(url))) return undefined;
  const method = methodOf(args);
  if (method === "DELETE") return DELETE;
  const github = urls.some((url) => /api\.github\.com/i.test(url));
  const body = args.join(" ");
  return github && (method === "POST" || method === "PATCH" || has(args, /^(-d|--data)/)) && (PUBLIC_FIELD.test(body) || (urls.some((url) => /\/(user\/repos|orgs\/[^/]+\/repos)($|\?)/.test(url)) && !/private["']?\s*[=:]\s*["']?true/i.test(body))) ? PUBLIC : undefined;
}

function deploys(name: string, args: string[]): boolean {
  const words = args.filter((arg) => !arg.startsWith("-"));
  const [first = "", second = ""] = words;
  const prod = has(args, /^(--prod|--production|--target=production)$/) || args.some((arg, i) => arg === "--target" && args[i + 1] === "production");
  switch (name) {
    case "wrangler":
      return first === "deploy" || first === "publish" || first === "rollback" || ((first === "pages" || first === "versions" || first === "containers") && (second === "deploy" || second === "publish")) || (first === "triggers" && second === "deploy");
    case "vercel":
      return prod || first === "promote" || first === "rollback";
    case "netlify":
      return first === "deploy" && (prod || has(args, /^-p$/));
    case "fly":
    case "flyctl":
    case "firebase":
    case "sam":
    case "cdk":
    case "serverless":
    case "sls":
      return words.includes("deploy");
    case "gcloud":
      return words.includes("deploy");
    case "supabase":
      return words.includes("deploy") || (first === "db" && second === "push");
    case "terraform":
      return first === "apply";
    case "pulumi":
      return first === "up";
    case "kubectl":
      return first === "apply" || first === "rollout";
    case "helm":
      return first === "install" || first === "upgrade";
    default:
      return false;
  }
}

// 引用と展開が済んだ1つのコマンドを見る。
export function releaseKindOf(segment: string[]): string | undefined {
  const [path = "", ...args] = unrun(segment);
  const name = programOf(path).replace(/(?<=.)@[\w.^~-]+$/, "");
  if (name === "gh") return gh(args);
  if (name === "git") return gitPush(args);
  if (name === "curl") return curl(args);
  if (has(args, /^--(dry-run|help)$|^(-h|help)$/)) return undefined;
  if (["npm", "pnpm", "yarn", "bun"].includes(name)) {
    const words = args.filter((arg) => !arg.startsWith("-"));
    const script = words[0] === "run" ? words[1] : words[0];
    if (script !== undefined && /^deploy($|[:._-])|[:._-]deploy($|[:._-])/.test(script) && !/\.(test|spec)\./.test(script) && !rehearses(script)) return DEPLOY;
    if (name !== "bun") return undefined;
  }
  if (name === "make" || name === "just") return args.some((arg) => /^deploy/.test(arg) && !rehearses(arg)) ? DEPLOY : undefined;
  // deploy で始まる名前のスクリプトを、直接か shell で動かす形。
  const script = /^(bash|sh|zsh|bun|node)$/.test(name) ? args.find((arg) => !arg.startsWith("-") && arg !== "run") : path.includes("/") ? path : undefined;
  if (script !== undefined && /(^|\/)deploy[\w-]*\.(sh|ts|js|mjs|py)$/.test(script) && !rehearses(script)) return DEPLOY;
  if (!SERVICE_CLIS.has(name) || has(args, /^--local$/)) return undefined;
  if (deploys(name, args)) return DEPLOY;
  return args.some((arg) => !arg.startsWith("-") && (DELETES.test(arg) || (name === "aws" && /^(delete|terminate)-/.test(arg)))) ? DELETE : undefined;
}

const bashKinds = (input: unknown) =>
  looseCommands(withoutTextHeredocs(String((input as { command?: unknown }).command ?? ""))).flatMap((segment) => releaseKindOf(segment) ?? []);

export function releaseKind(tool: string, input: unknown): string | undefined {
  if (tool === "Bash") return bashKinds(input)[0];
  if (tool === REMOVE_BOT_TOOL) return "足した bot の削除";
  // 利用者の MCP サーバーの道具は、名前で見る。
  const mcp = /^mcp__(?!cos__).+?__(.+)$/.exec(tool);
  if (!mcp) return undefined;
  const words = mcp[1]!.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[_-]+/);
  if (words.some((word) => /^(delete|destroy|remove|trash|purge|drop)$/.test(word))) return DELETE;
  return words.includes("deploy") ? DEPLOY : undefined;
}

// 押されるのを待つ長さ。過ぎても依頼は残り、後から押すと、同じ操作が1回だけ通る。
export const PERMIT_WAIT_MS = 540_000;

// refused は、ほかの柵が必ず断る操作。押してもらっても通らないので、待たない。
// passed は、通した操作を確認役に引き継ぐ。
export function guardRelease(permits: Permits, waitMs = PERMIT_WAIT_MS, refused: (command: string) => boolean = () => false, passed: (kinds: string[]) => void = () => {}): HookCallback {
  return async (input, _id, { signal }) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const kind = releaseKind(input.tool_name, input.tool_input);
    if (!kind) return {};
    const bot = input.agent_type ?? "bot";
    const command = input.tool_name === "Bash" ? String((input.tool_input as { command?: unknown }).command ?? "") : `${input.tool_name} ${JSON.stringify(input.tool_input)}`;
    if (input.tool_name === "Bash" && refused(command)) return {};
    const answer = await permits.ask({ bot, kind, command, cwd: input.cwd }, signal, waitMs);
    if (answer === "allowed") {
      if (input.tool_name === "Bash") passed(bashKinds(input.tool_input));
      return {};
    }
    return denyFinal(
      answer === "denied"
        ? `持ち主が画面で${kind}を許可しませんでした`
        : `${kind}は、持ち主が CoS の画面の「許可待ち」で1回押すまで実行できません。まだ押されていません。押されたら、同じコマンドを同じ場所でもう一度実行すると1回だけ通ります。そのことを報告に書いてください`,
    );
  };
}
