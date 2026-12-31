// 集めた事実を、文字の柵と同じ決まりで判断する。
import { ENTRANCE_AGENT } from "../../shared/protocol.ts";
import type { Approvals } from "../approvals.ts";
import { mergesPr, mergeViolation } from "../authority.ts";
import { createViolation } from "../creates.ts";
import { PROTECTED } from "../devguard.ts";
import { publicLeak } from "../leaks.ts";
import { ownedName, pushableRepo, writableRepo } from "../owners.ts";
import type { Permits } from "../permits.ts";
import { upstreamPost } from "../posts.ts";
import { publicRepoViolation, publicRepoWords } from "../publicguard.ts";
import { outgoingViolation } from "../pushes.ts";
import { judging, Unreadable } from "../pushlook.ts";
import { releaseKindOf } from "../releaseguard.ts";
import type { Visibility, World } from "../world.ts";
import { isLocal, repoOfDestination, type Facts, type GhFacts, type GitFacts, type Ref } from "./facts.ts";

export type Session = { bot: string; byOwner?: () => boolean };

export type Rules = {
  implements: (bot: string) => boolean;
  verifies: (bot: string) => boolean;
  mergers: () => string[];
  ownRepos: string[];
  visibility: (repo: string) => Promise<Visibility>;
  // 実装の役が新しいリポジトリの最初のコミットを置く場所。
  workPlace: (bot: string) => string;
  world: World;
  approvals: Approvals;
  permits: Permits;
};

// リポジトリを作る gh が中で打つ push。同じ gh の下から、そのリポジトリへの1回だけ通す。
export type Created = { pid: number; repo: string; until: number };

export type Call = { session: Session; cwd: string; chain: number[]; created: Created[] };

export type Verdict = { allow: true } | { deny: string } | { outgoing: true; parents?: Record<string, string> };

const ALLOW: Verdict = { allow: true };
const deny = (reason: string): Verdict => ({ deny: reason });
const CREATED_MS = 10 * 60_000;
const DELETE = "外のサービスやリポジトリのデータの削除";

const shown = (argv: string[]) => argv.map((word) => (/^[\w@%+=:,./#-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`)).join(" ");

const GH_POSTS = new Set(["pr create", "pr edit", "pr comment", "issue create", "issue edit", "issue comment"]);
// 中身を符号にして送るので、文を読んで確かめられない API。
const ENCODED = /(^|\/)repos\/[^/]+\/[^/]+\/(contents\/|git\/)/;

const changed = (refs: Ref[]) => refs.filter((ref) => ref.flag !== "=");

const seen = (repo: string, rules: Rules): Promise<Visibility | undefined> => rules.visibility(repo).catch(() => undefined);

async function pushViolation({ destinations, outgoing }: GitFacts, call: Call, rules: Rules): Promise<Verdict | undefined> {
  const implementer = rules.implements(call.session.bot);
  const { world } = rules;
  const judged = judging(world);
  const parents: Record<string, string> = {};
  let unseen = false;
  for (const { url, refs } of destinations) {
    if (isLocal(url)) continue;
    if (rules.verifies(call.session.bot)) return deny("検証する bot は git push を実行できません");
    const repo = repoOfDestination(url);
    if (!implementer) {
      if (!repo) continue;
      if (rules.ownRepos.includes(repo.toLowerCase())) return deny(`push 先の ${repo} は、bot の定義とサーバーのコードがあるリポジトリです`);
      const found = (await judged.references.repo(repo))?.visibility;
      if (found === "PUBLIC" || found === "INTERNAL") return deny(`push 先の ${repo} は ${found} のリポジトリです`);
      continue;
    }
    if (!repo) return deny(`push 先の ${url} は ${world.github.owner} の GitHub のリポジトリではありません`);
    const facts = await pushableRepo(repo, judged.target, judged.references);
    if (typeof facts === "string") return deny(`push 先の ${facts}`);
    if (changed(refs).some((ref) => ref.dst === `refs/heads/${facts.defaultBranch}`)) return deny(`${facts.defaultBranch} は ${repo} の既定のブランチです。直接は push できません`);
    if (changed(refs).some((ref) => ref.flag === "+")) return deny("強制 push をしないでください");
    const guarded = changed(refs).find((ref) => PROTECTED.test(ref.dst));
    if (guarded) return deny(`${guarded.dst} へ直接 push しないでください`);
    if (facts.isFork && changed(refs).some((ref) => ref.flag === "-" || ref.src === "" || !ref.dst.startsWith("refs/heads/"))) return deny(`${repo} は fork なので、ブランチを送る push だけができます`);
    if (facts.visibility === "PRIVATE" || changed(refs).every((ref) => ref.src === "")) continue;
    if (!outgoing) {
      unseen = true;
      if (facts.isFork && facts.parent) parents[url] = facts.parent;
      continue;
    }
    const commits = outgoing[url];
    if (!commits) return deny(`${repo} は public です。送る内容を確かめるので、push 先は origin のような remote の名前で指定してください`);
    const open = judged.assumed(repo) ? "公開範囲を調べられないので public とみなします" : "public です";
    const reason = await outgoingViolation(repo, commits, judged.references, open);
    if (reason) return deny(reason);
  }
  if (!unseen) return undefined;
  return Object.keys(parents).length > 0 ? { outgoing: true, parents } : { outgoing: true };
}

// 画面で許可が要る操作。hook が通した分の券があれば使い、無ければ許可待ちに出して、押された後のやり直しを待つ。
async function permitted(kind: string, argv: string[], { session, cwd }: Call, rules: Rules): Promise<Verdict> {
  if (session.bot === ENTRANCE_AGENT && !session.byOwner?.()) return deny("この返事は bot の知らせだけで始まったので、公開、削除、本番反映はできません");
  if (rules.permits.usePass(session, kind)) return ALLOW;
  const answer = await rules.permits.ask({ bot: session.bot, kind, command: shown(argv), cwd }, new AbortController().signal, 0);
  if (answer === "allowed") return ALLOW;
  return deny(`${kind}は、持ち主が CoS の画面の「許可待ち」で押すまで実行できません。許可待ちに出しました。押されたら、同じコマンドを同じ場所でもう一度実行すると1回だけ通ります。そのことを報告に書いてください`);
}

async function ghViolation({ words, repos, files }: GhFacts, call: Call, rules: Rules): Promise<string | undefined> {
  const { bot } = call.session;
  const { world } = rules;
  const verb = `${words[0]} ${words[1]}`;
  const text = [words.join("\n"), ...files.map((file) => file.text)].join("\n");
  const names = files.map((file) => file.name);
  if (rules.implements(bot)) {
    if (verb === "repo create") {
      const reason = await createViolation(shown(["gh", ...words]), call.cwd, rules.workPlace(bot), world);
      if (!reason && call.chain[1] !== undefined && repos[0]) call.created.push({ pid: call.chain[1], repo: repos[0].toLowerCase(), until: Date.now() + CREATED_MS });
      return reason;
    }
    if (!GH_POSTS.has(verb)) return undefined;
    if (repos.length === 0) return "書き込み先のリポジトリを確かめられません";
    for (const repo of repos) {
      const facts = ownedName(repo, world.github) === undefined ? await upstreamPost(verb, repo, words.slice(2), world) : await writableRepo(repo, world);
      if (typeof facts === "string") return facts;
      if (facts.visibility === "PRIVATE") continue;
      const leak = await publicLeak(names, text, world);
      if (leak) return `${repo} は public です。タイトルと本文を確認したところ、${leak}`;
    }
    return undefined;
  }
  let open = repos.length === 0;
  for (const repo of repos) {
    const found = await seen(repo, rules);
    if (found === undefined) return `${repo} の公開範囲を確かめられません`;
    open ||= found !== "PRIVATE";
  }
  if (!open) return undefined;
  if (words[0] === "api" && words.some((word) => ENCODED.test(word))) return "public かもしれないリポジトリのファイルやコミットを API で書く形は、中身を確かめられません";
  const leak = await publicLeak(names, text, world);
  return leak ? `public に出る書き込みを確認したところ、${leak}` : undefined;
}

export async function judge(facts: Facts, call: Call, rules: Rules): Promise<Verdict> {
  const { bot } = call.session;
  if (facts.opaque) return deny(`何をするかを確かめられないので実行していません。${facts.opaque}`);
  const argv = [facts.tool, ...facts.words];

  if (mergesPr(argv)) {
    const mergers = rules.mergers();
    if (!mergers.includes(bot)) return deny(`マージするのは ${mergers[0] ?? "マネージャー"} だけです。${bot} はマージできません`);
    const reason = await mergeViolation(shown(argv), rules.approvals, rules.world);
    return reason ? deny(reason) : ALLOW;
  }

  let kind = releaseKindOf(argv);
  if (facts.tool === "git") {
    const now = Date.now();
    const at = call.created.findIndex(
      (created) => created.until > now && call.chain.includes(created.pid) && facts.destinations.every(({ url }) => repoOfDestination(url)?.toLowerCase() === created.repo),
    );
    if (at >= 0) {
      call.created.splice(at, 1);
      return ALLOW;
    }
    const verdict = await pushViolation(facts, call, rules).catch((error: unknown) => {
      if (error instanceof Unreadable) return deny(error.message);
      throw error;
    });
    if (verdict) return verdict;
    // 別名や remote の設定で消す形は、語に出ない。
    if (facts.destinations.some(({ url, refs }) => !isLocal(url) && refs.some((ref) => ref.flag === "-"))) kind ??= DELETE;
  }

  const published = facts.tool === "gh" && ["repo", "gist", "api"].includes(facts.words[0] ?? "") ? publicRepoWords(argv.join(" ").replaceAll("\n", " ")) : undefined;
  if (kind) {
    // 入口の CoS の公開は画面の許可で通す。bot の公開の作成は、許可を待たせずに断る。
    if (published && bot !== ENTRANCE_AGENT) return deny(published);
    const verdict = await permitted(kind, argv, call, rules);
    if (!("allow" in verdict) || bot === ENTRANCE_AGENT) return verdict;
  }
  if (published) return deny(published);
  if (facts.tool === "gh") {
    const reason = await ghViolation(facts, call, rules);
    if (reason) return deny(reason);
  }
  return ALLOW;
}
