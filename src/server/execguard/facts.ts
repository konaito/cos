// bot と同じ環境と作業ディレクトリで、確認役が判断に使う事実を集める。bun で1ファイルにまとめるので、読み込む物を増やさない。
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { lines, type Outgoing } from "../outgoing.ts";

export type Ref = { flag: string; src: string; dst: string };
export type Destination = { url: string; refs: Ref[] };
export type GitFacts = { tool: "git"; words: string[]; destinations: Destination[]; outgoing?: Record<string, Outgoing> };
export type GhFacts = { tool: "gh"; words: string[]; repos: string[]; files: { name: string; text: string }[] };
export type Facts = (GitFacts | GhFacts) & { opaque?: string };

// pass は、そのまま本物に渡してよい。failed は、本物の dry-run が失敗したので、何も送らずに同じ失敗を返す。
export type Collected = "pass" | { failed: { code: number; message: string } } | Facts;

export type Ran = { code: number; out: string; err: string };
export type Run = (args: string[]) => Ran;

const MAX_BYTES = 20 * 1024 * 1024;
const GLOBALS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--attr-source"]);

// 別名の中身を、引用を解いて語に分ける。
export function split(text: string): string[] {
  return [...text.matchAll(/(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s"'\\])+/g)].map(([word]) =>
    word.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'|\\(.)/g, (_all, double?: string, single?: string, escaped?: string) => double?.replace(/\\(.)/g, "$1") ?? single ?? escaped!),
  );
}

export const isLocal = (url: string) => url.startsWith("file://") || !/^[^/]*:/.test(url);
// dry-run は宛先の利用者名を落として出すので、比べる側も落とす。
const withoutUser = (url: string) => url.replace(/^([a-z+]+:\/\/)?[^/@:]*(:[^/@]*)?@/i, "$1");

const GITHUB_DESTINATION = /^(?:[a-z+]+:\/\/)?(?:[^/@]*@)?(?:ssh\.)?github\.com(?::\d+)?[:/]+([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;
export const repoOfDestination = (url: string): string | undefined => GITHUB_DESTINATION.exec(url)?.[1];

export function parsePorcelain(text: string): Destination[] {
  const found: Destination[] = [];
  for (const line of lines(text)) {
    if (line.startsWith("To ")) found.push({ url: line.slice(3).trim(), refs: [] });
    const [flag = "", pair] = line.split("\t");
    const at = pair?.indexOf(":") ?? -1;
    if (flag.length === 1 && at >= 0) found.at(-1)?.refs.push({ flag, src: pair!.slice(0, at), dst: pair!.slice(at + 1) });
  }
  return found;
}

function globalsEnd(words: string[]): number {
  let at = 0;
  while (words[at]?.startsWith("-")) at += GLOBALS_WITH_VALUE.has(words[at]!) ? 2 : 1;
  return at;
}

export function gitFacts(args: string[], git: Run, externalExists: (name: string) => boolean): Collected {
  const globals: string[] = [];
  let words = args;
  const takeGlobals = () => {
    const at = globalsEnd(words);
    globals.push(...words.slice(0, at));
    words = words.slice(at);
  };
  takeGlobals();
  const read = (...more: string[]) => git([...globals, ...more]);
  const unreadable = (opaque: string): Facts => ({ tool: "git", words, destinations: [], opaque });
  const builtins = new Set(lines(git(["--list-cmds=main"]).out));
  for (let depth = 0; words[0] !== undefined && !builtins.has(words[0]); depth++) {
    const [name = "", ...rest] = words;
    const alias = read("config", "--get", `alias.${name}`);
    // シェルの別名と外部コマンドの中で呼ぶ git は、その時に確認役を通る。
    if (alias.code !== 0) return externalExists(`git-${name}`) ? "pass" : unreadable(`git ${name} は、別名にも外部コマンドにもありません`);
    if (alias.out.startsWith("!")) return "pass";
    if (depth >= 5) return unreadable("別名が深すぎます");
    words = [...split(alias.out.trim()), ...rest];
    takeGlobals();
  }
  const [sub = "", ...rest] = words;
  if (sub === "send-pack" && rest.includes("--stateless-rpc")) return "pass";
  if (sub === "send-pack" || sub === "http-push") return unreadable("push を通さずに送る下位コマンドです");
  if (sub !== "push") return "pass";
  // dry-run を打ち消す指定があると、調べるつもりの実行が実際に送る。
  if (rest.some((arg) => /^--no-(d|po)/.test(arg))) return unreadable("--no-dry-run の類は付けないでください");

  const end = rest.indexOf("--");
  const options = end < 0 ? rest : rest.slice(0, end);
  const after = end < 0 ? [] : rest.slice(end);
  // 宛先と ref は、別名、refspec、設定の解き方を git 自身に任せる。
  const dry = read("push", "--dry-run", "--porcelain", "--no-verify", ...options, "--no-quiet", ...after);
  if (dry.code !== 0) return { failed: { code: dry.code, message: dry.err || dry.out } };
  const destinations = parsePorcelain(dry.out);
  if (destinations.length === 0) return unreadable("push の宛先を読めません");
  // 手元の場所への push は GitHub に届かない。親から切り離して流す試験が使うので、サーバーに聞かない。
  return destinations.every(({ url }) => isLocal(url)) ? "pass" : { tool: "git", words, destinations };
}

// 手元の追跡 ref は、読み出し元が push 先と違うと宛先の中身を表さないので、push 先に聞く。
async function haveOf(read: (args: string[]) => Promise<string>, { name, url }: { name: string; url: string }): Promise<string[]> {
  const advertised = lines(await read(["ls-remote", "--refs", url])).map((line) => line.split("\t"));
  const known = advertised.length > 0 ? lines(await read(["rev-list", "--no-walk", "--ignore-missing", ...advertised.map(([id]) => id!)])) : [];
  const fetched = advertised.every(([id, ref]) => !ref!.startsWith("refs/heads/") || known.includes(id!));
  // 宛先のブランチの先頭が手元に無いと、送らない古い履歴まで読むので、そのときだけ追跡 ref でも除く。
  const tracked = !fetched && (await read(["remote", "get-url", name])).trim() === url;
  return tracked ? [...known, `--remotes=${name}`] : known;
}

// 名前の付いた remote の宛先なら、その remote にまだ無いコミットを返す。
export async function collectOutgoing(
  args: string[],
  destinations: Destination[],
  git: Run,
  outgoing: (git: (args: string[]) => Promise<string>, have: string[], sources: string[]) => Promise<Outgoing>,
  parents: Record<string, string> = {},
): Promise<Record<string, Outgoing>> {
  // git replace で差し替えた見え方ではなく、実際に送る物を読む。
  const globals = ["--no-replace-objects", ...args.slice(0, globalsEnd(args))];
  const read = async (more: string[]) => {
    const { code, out, err } = git([...globals, ...more]);
    if (code !== 0) throw new Error(err.trim().slice(0, 200));
    return out;
  };
  const remotes = lines(await read(["remote"]));
  const found: Record<string, Outgoing> = {};
  for (const { url, refs } of destinations) {
    let target: { name: string; url: string } | undefined;
    const known: string[] = [];
    const parent = parents[url]?.toLowerCase();
    for (const name of remotes) {
      if (parent && lines(await read(["remote", "get-url", "--all", name])).some((other) => repoOfDestination(other)?.toLowerCase() === parent)) known.push(`--remotes=${name}`);
      const match = lines(await read(["remote", "get-url", "--push", "--all", name])).find((other) => withoutUser(other) === withoutUser(url));
      if (match) target ??= { name, url: match };
    }
    const sources = refs.filter((ref) => ref.src !== "" && ref.flag !== "=").map((ref) => ref.src);
    if (target && sources.length > 0) {
      const sent = await outgoing(read, [...(await haveOf(read, target)), ...known], sources);
      found[url] = { ...sent, text: [...refs.map((ref) => ref.dst), sent.text].join("\n") };
    }
  }
  return found;
}

const GH_GROUPS = new Set("agent-task alias api attestation auth browse cache codespace completion config extension gist gpg-key help issue label org pr preview project release repo ruleset run search secret ssh-key status variable version workflow".split(" "));
const LOCAL_GROUPS = new Set(["auth", "alias", "attestation", "browse", "codespace", "completion", "config", "extension", "help", "search", "status", "version"]);
const READ_VERBS: Record<string, string> = {
  pr: "view list status checks diff checkout",
  issue: "view list status",
  repo: "view list clone set-default",
  run: "view list watch download",
  release: "view list download",
  workflow: "view list",
  ruleset: "view list check",
  label: "list",
  secret: "list",
  variable: "list get",
  cache: "list",
  org: "list",
  "ssh-key": "list",
  "gpg-key": "list",
  gist: "view list clone",
  project: "view list item-list field-list",
};

const valuesOf = (args: string[], names: string[]) =>
  args.flatMap((arg, i) => {
    if (names.includes(arg)) return [args[i + 1] ?? ""];
    const long = names.find((name) => name.startsWith("--") && arg.startsWith(`${name}=`));
    if (long) return [arg.slice(long.length + 1)];
    const short = names.find((name) => name.length === 2 && arg.startsWith(name) && arg.length > 2);
    return short ? [arg.slice(2).replace(/^=/, "")] : [];
  });

type ReadFile = (path: string) => string | undefined;

// api の呼び出しが読むだけかを見る。graphql は、query を読めて mutation が無いときだけ読むとする。
function apiReads(args: string[], readFile: ReadFile): boolean {
  const fields = valuesOf(args, ["-f", "--raw-field", "-F", "--field"]);
  const input = valuesOf(args, ["--input"]).length > 0;
  if (args.includes("graphql")) {
    const queries = fields.flatMap((field) => (field.startsWith("query=") ? [field.slice(6)] : []));
    const texts = queries.map((query) => (query.startsWith("@") ? readFile(query.slice(1)) : query));
    return !input && texts.length > 0 && texts.every((text) => text !== undefined && !/\bmutation\b/.test(text));
  }
  const method = valuesOf(args, ["-X", "--method"]).at(-1)?.toUpperCase();
  return method ? method === "GET" : fields.length === 0 && !input;
}

export function ghReads(words: string[], readFile: ReadFile): boolean {
  const help = words.some((word, i) => word === "--help" && !words[i - 1]?.startsWith("-"));
  const [group = "", verb = ""] = words;
  if (group === "" || group === "--version" || help || LOCAL_GROUPS.has(group)) return true;
  if (group === "api") return apiReads(words.slice(1), readFile);
  return READ_VERBS[group]?.split(" ").includes(verb) ?? false;
}

export type Alias = { name: string; expansion: string };

export function parseAliases(text: string): Alias[] {
  const bare = (value: string) => value.replace(/^(["'])(.*)\1$/, "$2");
  return lines(text).flatMap((line) => {
    const match = /^("[^"]*"|'[^']*'|[^:\s][^:]*):\s+(.*)$/.exec(line);
    return match ? [{ name: bare(match[1]!), expansion: bare(match[2]!.trim()) }] : [];
  });
}

// 別名を解いた語。シェルを通す別名と拡張は "pass"。中で呼ぶ gh と git は、その時に確認役を通る。
export function ghWords(args: string[], aliases: Alias[]): string[] | "pass" | { opaque: string } {
  let words = args;
  const lead: string[] = [];
  const takeRepo = () => {
    for (;;) {
      const [word = ""] = words;
      const length = word === "-R" || word === "--repo" ? 2 : /^(-R.|--repo=)/.test(word) ? 1 : 0;
      if (length === 0) return;
      lead.push(...words.slice(0, length));
      words = words.slice(length);
    }
  };
  takeRepo();
  const [alias] = aliases.filter(({ name }) => `${words.join(" ")} `.startsWith(`${name} `)).sort((a, b) => b.name.length - a.name.length);
  if (alias) {
    if (alias.expansion.startsWith("!")) return "pass";
    if (/^[|>]/.test(alias.expansion)) return { opaque: "複数行の別名は、中身を確かめられません" };
    const rest = words.slice(alias.name.split(" ").length);
    const used = new Set<number>();
    const expanded = split(alias.expansion).map((word) =>
      word.replace(/\$(\d+)/g, (all, n: string) => {
        used.add(Number(n) - 1);
        return rest[Number(n) - 1] ?? all;
      }),
    );
    words = [...expanded, ...rest.filter((_word, i) => !used.has(i))];
  } else if (words[0] && !words[0].startsWith("-") && !GH_GROUPS.has(words[0])) return "pass";
  const [group = "", ...tail] = words;
  words = tail;
  takeRepo();
  const [verb, ...more] = words;
  // 宛先のフラグは下位コマンドの直後に置く。値を取るフラグや "--" の後に置くと、フラグとして読めなくなる。
  if (group === "api") return [group, ...lead, ...words];
  return [group, ...(verb === undefined ? [] : [verb === "new" ? "create" : verb]), ...lead, ...more];
}

export type GhContext = { gh: Run; git: Run; cwd: string; env: Record<string, string | undefined>; home: string; stdin: () => string };

const REPO = /^(?:https?:\/\/)?(?:github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;
const GITHUB_PATH = /github\.com[:/]+([\w.-]+\/[\w.-]+?)(?:\.git)?(?=$|[/?#\s])/i;

// フラグが値を取るかは下位コマンドごとに違う。gh 2.108 の --help の写しで、= が付く名前は値を取る。
const GH_FLAGS: Record<string, string> = {
  api: "--allow-escape-sequences --cache= -F= --field= -H= --header= --hostname= -i --include --input= -q= --jq= -X= --method= --paginate -p= --preview= -f= --raw-field= --silent --slurp -t= --template= --verbose",
  "issue create": "-a= --assignee= --attach= --blocked-by= --blocking= -b= --body= -F= --body-file= -e --editor -l= --label= -m= --milestone= --parent= -p= --project= --recover= -T= --template= -t= --title= --type= -w --web",
  "issue comment": "--attach= -b= --body= -F= --body-file= --create-if-none --delete-last --edit-last -e --editor -w --web --yes",
  "issue edit": "--add-assignee= --add-blocked-by= --add-blocking= --add-label= --add-project= --add-sub-issue= --attach= -b= --body= -F= --body-file= -m= --milestone= --parent= --remove-assignee= --remove-blocked-by= --remove-blocking= --remove-label= --remove-milestone --remove-parent --remove-project= --remove-sub-issue= --remove-type -t= --title= --type=",
  "issue close": "-c= --comment= --duplicate-of= -r= --reason=",
  "issue reopen": "-c= --comment=",
  "pr create": "-a= --assignee= --attach= -B= --base= -b= --body= -F= --body-file= -d --draft --dry-run -e --editor -f --fill --fill-first --fill-verbose -H= --head= -l= --label= -m= --milestone= --no-maintainer-edit -p= --project= --recover= -r= --reviewer= -T= --template= -t= --title= -w --web",
  "pr comment": "--attach= -b= --body= -F= --body-file= --create-if-none --delete-last --edit-last -e --editor -w --web --yes",
  "pr edit": "--add-assignee= --add-label= --add-project= --add-reviewer= --attach= -B= --base= -b= --body= -F= --body-file= -m= --milestone= --remove-assignee= --remove-label= --remove-milestone --remove-project= --remove-reviewer= -t= --title=",
  "pr close": "-c= --comment= -d --delete-branch",
  "pr reopen": "-c= --comment=",
  "pr review": "-a --approve --attach= -b= --body= -F= --body-file= -c --comment -r --request-changes",
  "repo create": "--add-readme -c --clone -d= --description= --disable-issues --disable-wiki -g= --gitignore= --hash-algorithm= -h= --homepage= --include-all-branches --internal -l= --license= --private --public --push -r= --remote= -s= --source= -t= --team= -p= --template=",
  "repo edit": "--accept-visibility-change-consequences --add-topic= --allow-forking --allow-update-branch --default-branch= --delete-branch-on-merge -d= --description= --enable-advanced-security --enable-auto-merge --enable-discussions --enable-issues --enable-merge-commit --enable-projects --enable-rebase-merge --enable-secret-scanning --enable-secret-scanning-push-protection --enable-squash-merge --enable-wiki -h= --homepage= --remove-topic= --squash-merge-commit-message= --template --visibility=",
};

// sure でない語は、直前の分からないフラグの値かもしれない。
type Word = { value: string; sure: boolean };

// tangled は、表に無い短いフラグの後ろに R が続き、宛先の指定かもしれないこと。
function readGhArgs(words: string[], table: string): { named: Word[]; positional: Word[]; tangled: boolean } {
  const takesValue = new Map<string, boolean>();
  for (const flag of `-R= --repo= --help ${table}`.split(" ")) takesValue.set(flag.replace(/=$/, ""), flag.endsWith("="));
  const named: Word[] = [];
  const positional: Word[] = [];
  let unsure = false;
  let tangled = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const sure = !unsure;
    unsure = false;
    if (word === "--") {
      positional.push(...words.slice(i + 1).map((value) => ({ value, sure: true })));
      break;
    }
    if (word === "-" || !word.startsWith("-")) {
      positional.push({ value: word, sure });
      continue;
    }
    let name: string;
    let value: string | undefined;
    if (word.startsWith("--")) {
      const at = word.indexOf("=");
      name = at < 0 ? word : word.slice(0, at);
      if (at >= 0) value = word.slice(at + 1);
    } else {
      let last = 1;
      while (takesValue.get(`-${word[last]}`) === false && last + 1 < word.length && word[last + 1] !== "=") last++;
      name = `-${word[last]}`;
      if (last + 1 < word.length) value = word.slice(last + 1).replace(/^=/, "");
    }
    const takes = takesValue.get(name);
    if (takes === undefined) {
      unsure = !/^(--[^=]+|-[^-])=/.test(word);
      tangled ||= /^-[^-=][^=]*R/.test(word);
    } else if (takes) {
      value ??= words[++i];
      if ((name === "-R" || name === "--repo") && value !== undefined) named.push({ value, sure });
    }
  }
  return { named, positional, tangled };
}

// 対象の位置の語が指すリポジトリ。ほかのグループの位置の引数は、番号、名前、ファイル、本文。
// null は、宛先を指す形なのに読めない語。
function targetRepo(group: string, verb: string, target: string, at: number): string | null | undefined {
  const url = /:\/\/|^git@/.test(target);
  if (group === "pr" || group === "issue") {
    if (url) return GITHUB_PATH.exec(target)?.[1] ?? null;
    return verb === "transfer" ? REPO.exec(target)?.[1] : undefined;
  }
  if (group !== "repo" || ["autolink", "deploy-key", "gitignore", "license"].includes(verb)) return undefined;
  if (url) return GITHUB_PATH.exec(target)?.[1] ?? null;
  return REPO.exec(target)?.[1] ?? (at === 0 && target.includes("/") ? null : undefined);
}

function reposOf(words: string[], { git, env }: GhContext): string[] | { opaque: string } {
  const [group = "", verb = ""] = words;
  const api = group === "api";
  const args = readGhArgs(words.slice(api ? 1 : 2), GH_FLAGS[api ? "api" : `${group} ${verb}`] ?? "");
  const fallback = () => (env.GH_REPO ? [env.GH_REPO] : lines(git(["remote", "-v"]).out).flatMap((line) => GITHUB_PATH.exec(line.split(/\s+/)[1] ?? "")?.[1] ?? []));
  // gist の宛先はリポジトリではない。
  if (args.tangled && group !== "gist") return { opaque: "短いフラグのまとまりから書き込み先を読めません。短いフラグはまとめず、値も離して書いてください（形を直す: -R <owner/repo> を分けて書く）" };
  const named = args.named.map(({ value }) => value);
  if (api) {
    const endpoint = args.positional[0]?.value ?? "";
    const path = /^(?:https:\/\/api\.github\.com)?\/?repos\/([\w.-]+\/[\w.-]+)/i.exec(endpoint)?.[1];
    if (path) named.push(path);
    if (/\{(owner|repo)\}/.test(endpoint)) named.push(...fallback());
  } else {
    const read = args.positional.map(({ value, sure }, at) => ({ repo: targetRepo(group, verb, value, at), sure, at }));
    if (read.some(({ repo, sure }) => repo === null && sure)) return { opaque: "書き込み先の指定を読めません" };
    const targets = read.flatMap(({ repo, sure, at }) => (repo ? [{ repo, sure, at }] : []));
    named.push(...targets.map(({ repo }) => repo));
    const located = args.named.some(({ sure }) => sure) || targets.some(({ sure, at }) => sure && at === 0);
    // gist の宛先はリポジトリではない。
    if (!located && group !== "gist") named.push(...fallback());
  }
  return [...new Set(named.map((repo) => REPO.exec(repo)?.[1] ?? repo))];
}

// 書き込みで外に出るファイルの中身。読めない物があれば opaque。
function filesOf(words: string[], context: GhContext): GhFacts["files"] | { opaque: string } {
  const [group = "", verb = "", ...rest] = words;
  const paths: string[] = [];
  if (group === "api") {
    paths.push(...valuesOf(words, ["--input"]));
    paths.push(...valuesOf(words, ["-F", "--field"]).flatMap((field) => /^[^=]*=@(.*)$/.exec(field)?.[1] ?? []));
  } else {
    paths.push(...valuesOf(words, ["--body-file", "--notes-file", "--input", "-F"]));
    paths.push(...words.flatMap((word, i) => (/^-[a-zA-Z]+F$/.test(word) ? [words[i + 1] ?? ""] : [])));
  }
  if ((group === "release" && (verb === "create" || verb === "upload")) || (group === "gist" && (verb === "create" || verb === "edit"))) {
    const positional = rest.filter((arg) => !arg.startsWith("-")).map((arg) => arg.replace(/#[^/]*$/, ""));
    paths.push(...positional.filter((path) => path === "-" || statSync(resolve(context.cwd, path), { throwIfNoEntry: false })?.isFile()));
    if (group === "gist" && verb === "create" && positional.length === 0) paths.push("-");
  }
  const files: GhFacts["files"] = [];
  let total = 0;
  for (const path of new Set(paths)) {
    if (path === "-") {
      files.push({ name: "-", text: context.stdin() });
      continue;
    }
    const full = resolve(context.cwd, path.replace(/^~(?=\/)/, context.home));
    const stat = statSync(full, { throwIfNoEntry: false });
    if (!stat?.isFile()) return { opaque: `ファイル ${path} を読めないので、中身を確かめられません` };
    total += stat.size;
    if (total > MAX_BYTES) return { opaque: `ファイル ${path} が大きすぎて、中身を確かめられません` };
    files.push({ name: path, text: readFileSync(full, "utf8") });
  }
  return files;
}

export function ghFacts(args: string[], context: GhContext): Collected {
  const words = ghWords(args, parseAliases(context.gh(["alias", "list"]).out));
  if (words === "pass") return "pass";
  if (!Array.isArray(words)) return { tool: "gh", words: args, repos: [], files: [], opaque: words.opaque };
  const readFile = (path: string) => {
    if (path === "-") return context.stdin();
    try {
      return readFileSync(resolve(context.cwd, path), "utf8");
    } catch {
      return undefined;
    }
  };
  if (ghReads(words, readFile)) return "pass";
  const unreadable = (opaque: string): Facts => ({ tool: "gh", words, repos: [], files: [], opaque });
  const [group = "", verb = ""] = words;
  if (group.startsWith("-") || (group !== "api" && verb.startsWith("-"))) return unreadable("下位コマンドより前のフラグは読めません。フラグは下位コマンドの後に書いてください");
  const repos = reposOf(words, context);
  if (!Array.isArray(repos)) return unreadable(repos.opaque);
  const facts: GhFacts = { tool: "gh", words, repos, files: [] };
  if (["pr", "issue", "gist", "release"].includes(words[0]!) && words.some((word) => /^(--web|--editor|-w|-e)$/.test(word))) return { ...facts, opaque: "ブラウザやエディタで書く文は、中身を確かめられません" };
  const files = filesOf(words, context);
  return Array.isArray(files) ? { ...facts, files } : { ...facts, opaque: files.opaque };
}
