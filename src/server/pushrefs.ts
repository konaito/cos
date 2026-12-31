// push の引数が remote のどこへ届くかを、手元の git だけで解決する（通信しない）。
import type { World } from "./world.ts";

export type Refs = { dir: string; remote: string; branches: string[]; settled: boolean };

const EXPANDED = /[$`[\]]/;
const MATCHING = /[*?]/;
const UPSTREAM = /^(upstream|tracking)$/;

async function read(world: World, dir: string, ...args: string[]): Promise<string[]> {
  const { out, code } = await world.git(dir, args);
  return code === 0 ? out.split("\n").filter((line) => line !== "") : [];
}

// リダイレクトの前に付いた語は、シェルが git の引数として渡す。リダイレクト先は渡さない。
function argumentsOf(words: string[]): string[] {
  const args: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const [word, rest] = [words[i]!.split(/[<>]/)[0]!, /[<>].*$/.exec(words[i]!)?.[0]];
    if (rest === undefined) args.push(word);
    else {
      if (!/^\d*$/.test(word)) args.push(word);
      if (/[<>]$/.test(rest)) i++;
    }
  }
  return args;
}

const branchOf = (ref: string) => ref.replace(/^(refs\/)?heads\//, "");

export type Reach = "default" | "unreadable" | undefined;

async function reachOf(ref: string, { dir, remote, settled }: Refs, defaultBranch: string, world: World): Promise<Reach> {
  if (EXPANDED.test(ref)) return "unreadable";
  const spec = ref.replace(/^\+/, "");
  if (spec === ":" || MATCHING.test(spec)) return "default";
  const colon = spec.indexOf(":");
  if (colon >= 0) return branchOf(spec.slice(colon + 1) || spec.slice(0, colon)) === defaultBranch ? "default" : undefined;

  const name = spec === "@" ? "HEAD" : spec;
  const [full] = await read(world, dir, "rev-parse", "--symbolic-full-name", name);
  const [pointed] = await read(world, dir, "symbolic-ref", "-q", name);
  const [behind] = full ? await read(world, dir, "symbolic-ref", "-q", full) : [];
  const candidates = [spec, full, pointed, behind].filter((found): found is string => !!found);

  // HEAD のような別名の行き先は、前のコマンドで変わる。
  if (pointed && !settled) return "unreadable";
  if ((await read(world, dir, "config", "--get-all", `remote.${remote}.push`)).length > 0) return "unreadable";
  const [pushDefault = ""] = await read(world, dir, "config", "--get", "push.default");
  if (UPSTREAM.test(pushDefault)) {
    if (!settled) return "unreadable";
    if (!pointed && full?.startsWith("refs/heads/")) candidates.push(...(await read(world, dir, "config", "--get-all", `branch.${branchOf(full)}.merge`)));
  }
  return candidates.some((found) => branchOf(found) === defaultBranch) ? "default" : undefined;
}

export async function reachesDefault(push: Refs, defaultBranch: string, world: World): Promise<Reach> {
  let unreadable: Reach;
  for (const ref of argumentsOf(push.branches)) {
    const reach = await reachOf(ref, push, defaultBranch, world);
    if (reach === "default") return reach;
    unreadable ??= reach;
  }
  return unreadable;
}

async function isLocalBranch(ref: string, dir: string, world: World): Promise<boolean> {
  if (/^\+|:/.test(ref)) return false;
  const full = `refs/heads/${ref.replace(/^refs\/heads\//, "")}`;
  // for-each-ref の名前は大文字と小文字を区別する。2つめの欄は symref の指す先で、ブランチそのものなら空。
  const listed = await read(world, dir, "for-each-ref", "--format=%(refname) %(symref)", full);
  const [resolved] = await read(world, dir, "rev-parse", "--symbolic-full-name", ref);
  return listed.includes(`${full} `) && resolved === full;
}

async function reshaped({ dir, remote, branches }: Refs, world: World): Promise<string | undefined> {
  const config = async (...args: string[]) => (await read(world, dir, "config", ...args)).at(-1);
  if (await config("--get-all", `remote.${remote}.push`)) return `remote.${remote}.push`;
  if (await config("--get-all", `remote.${remote}.mirror`)) return `remote.${remote}.mirror`;
  if ((await config("--type=bool", "--get", "push.followTags")) === "true") return "push.followTags";
  if (/^(on-demand|only)$/.test((await config("--get", "push.recurseSubmodules")) ?? "")) return "push.recurseSubmodules";
  if ((await config("--type=bool", "--get", "submodule.recurse")) === "true") return "submodule.recurse";
  if (!UPSTREAM.test((await config("--get", "push.default")) ?? "")) return undefined;
  for (const ref of branches) {
    const branch = ref.replace(/^refs\/heads\//, "");
    const merge = await config("--get-all", `branch.${branch}.merge`);
    if (merge && merge !== `refs/heads/${branch}`) return "push.default と upstream";
  }
  return undefined;
}

// 引数がローカルのブランチそのもので、同じ名前のブランチへ届くと確かめられなければ、理由を返す。
export async function unverified(push: Refs, world: World): Promise<string | undefined> {
  if (!push.settled) return "push の前に、状態を変えうるコマンドがつないであります";
  if (push.branches.some((ref) => /[<>]/.test(ref))) return "ファイルへの出力や入力の指定（リダイレクト）が付いています";
  for (const ref of push.branches) if (!(await isLocalBranch(ref, push.dir, world))) return `${ref} がローカルのブランチの名前だと確かめられません`;
  const setting = await reshaped(push, world);
  return setting ? `git の設定（${setting}）で、送る先や送る物が変わりえます` : undefined;
}
