import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Approvals } from "../src/server/approvals.ts";
import { guardAuthority } from "../src/server/authority.ts";
import { Claims } from "../src/server/claims.ts";
import { denyPublicRepo } from "../src/server/publicguard.ts";
import { guardTracker } from "../src/server/trackerguard.ts";
import { realWorld, type run } from "../src/server/world.ts";
import { github, NOREPLY, policy, signal, SPACE, tracker, type HookOutput } from "./support.ts";

const HEAD = "a".repeat(40);
const RESET = 1_800_000_000;
const clock = new Date(RESET * 1000).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });

type Answer = { code: number; out: string; err: string };
const ok = (out: string): Answer => ({ code: 0, out, err: "" });
const fail = (err: string, out = ""): Answer => ({ code: 1, out, err });

const LIMIT = fail("GraphQL: API rate limit already exceeded for user ID 1.");
const BROKEN = fail("HTTP 502: Bad Gateway");
const AUTH = fail("HTTP 401: Bad credentials");
const NETWORK = fail("error connecting to api.github.com");
const NOT_FOUND = fail("gh: Not Found (HTTP 404)", 'HTTP/2.0 404 Not Found\r\n\r\n{"message":"Not Found"}');
const UNRESOLVED = fail("GraphQL: Could not resolve to a Repository with the name 'alice/closed'.");

type Repo = { visibility?: "PUBLIC" | "PRIVATE" | "INTERNAL"; fork?: boolean; branch?: string; name?: string };

const graphqlOf = (repo: string, { visibility = "PRIVATE", fork = false, branch = "main", name = repo }: Repo = {}) =>
  ok(JSON.stringify({ nameWithOwner: name, visibility, isFork: fork, defaultBranchRef: { name: branch } }));
const restOf = (repo: string, { visibility = "PRIVATE", fork = false, branch = "main", name = repo }: Repo = {}) =>
  ok(`HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 10\r\n\r\n${JSON.stringify({ full_name: name, visibility: visibility.toLowerCase(), fork, default_branch: branch })}`);

type GitHub = {
  graphql?: (repo: string) => Answer;
  rest?: (repo: string) => Answer;
  probe?: Answer;
  emails?: string;
  files?: string;
  text?: string;
  url?: string;
};

function scene(initial: GitHub = {}) {
  let now = initial;
  const calls: string[] = [];
  const exec: typeof run = async (given) => {
    const cmd = given.filter((word) => word !== "--no-replace-objects");
    const line = cmd.join(" ");
    if (cmd[0] === "gh") {
      if (cmd[1] === "repo" && cmd[2] === "view") {
        calls.push(`graphql ${cmd[3]}`);
        return (now.graphql ?? graphqlOf)(cmd[3]!);
      }
      if (cmd[2] === "graphql") {
        calls.push("probe");
        return now.probe ?? ok(`HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: ${RESET}\r\n\r\n{}`);
      }
      if (cmd[1] === "api" && cmd[3]?.startsWith("repos/")) {
        const repo = cmd[3].slice("repos/".length);
        calls.push(`rest ${repo}`);
        return (now.rest ?? restOf)(repo);
      }
    }
    if (line.includes("remote get-url")) return ok(`${now.url ?? "https://github.com/alice/closed.git"}\n`);
    const asked = cmd.at(-1)!;
    if (cmd[3] === "for-each-ref") return ok(`${asked} \n`);
    if (cmd[3] === "cat-file") return ok("commit\n");
    if (cmd[3] === "rev-parse") return ok(`refs/heads/${asked.replace(/^refs\/heads\//, "")}\n`);
    if (cmd[3] === "symbolic-ref" || cmd[3] === "config") return fail("");
    if (line.includes("remote -v"))return ok(`origin\t${now.url ?? "https://github.com/alice/closed.git"} (push)\n`);
    if (line.includes(" log ")) {
      if (line.includes("%ae")) return ok(`${now.emails ?? NOREPLY}\n`);
      if (line.includes("--name-only")) return ok(`${now.files ?? "README.md"}\n`);
      if (line.includes("--format=raw")) return ok(`${now.text ?? "文を直す"}\n`);
      return ok("+使い方を足す\n");
    }
    throw new Error(`偽の exec が知らないコマンド: ${line}`);
  };
  const world = realWorld({ github, projectsDir: "/w" }, exec, new Map());
  const approvals = new Approvals(join(mkdtempSync(join(tmpdir(), "cos-push-lookup-")), "approvals"));
  const claims = new Claims("cos:c:t", async () => ({ code: 0, text: "担当を取った" }), () => {});
  const hooks = {
    authority: guardAuthority(policy, SPACE, approvals, world),
    publicRepo: denyPublicRepo(policy, github, exec),
    tracker: guardTracker(policy, tracker, claims, world),
  };
  const reason = async (hook: keyof typeof hooks, bot: string, command: string) => {
    const input = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, agent_type: bot, agent_id: "a", cwd: tmpdir(), session_id: "s" };
    const output = (await hooks[hook](input as never, "t", signal)) as HookOutput;
    return output.hookSpecificOutput?.permissionDecision === "deny" ? output.hookSpecificOutput.permissionDecisionReason : undefined;
  };
  return {
    calls,
    approvals,
    set: (next: GitHub) => {
      now = next;
      calls.length = 0;
    },
    push: (command = "git -C /w/x push origin fix") => reason("authority", "implementer", command),
    otherPush: (command = "git -C /w/x push origin fix") => reason("publicRepo", "dev-manager", command),
    authority: (bot: string, command: string) => reason("authority", bot, command),
    tracker: (command: string) => reason("tracker", "implementer", command),
  };
}

const down = (graphql: Answer = LIMIT, rest: Answer = BROKEN): GitHub => ({ graphql: () => graphql, rest: () => rest });
const CHAINED = "git -C /w/x status && git -C /w/x push origin fix";

async function remembered(first: Repo = {}) {
  const s = scene({ graphql: (repo) => graphqlOf(repo, first) });
  await s.push();
  return s;
}

describe("実装の bot の push", () => {
  test("調べに成功した private は、gh を1回だけ呼んで通す", async () => {
    const s = scene();
    expect(await s.push(CHAINED)).toBeUndefined();
    expect(s.calls).toEqual(["graphql alice/closed"]);
  });

  test("GraphQL だけが失敗したら REST で1回調べ直し、上限の時刻は調べない", async () => {
    const s = scene({ graphql: () => LIMIT });
    expect(await s.push(CHAINED)).toBeUndefined();
    expect(s.calls).toEqual(["graphql alice/closed", "rest alice/closed"]);
  });

  test("REST で public と分かれば、public の条件を掛ける", async () => {
    const s = scene({ graphql: () => BROKEN, rest: (repo) => restOf(repo, { visibility: "PUBLIC" }) });
    expect(await s.push()).toBeUndefined();
    expect(await s.push(CHAINED)).toContain("単独のコマンド");
  });

  test.each([
    ["上限", down(), `${clock}に解けるので`],
    ["上限で時刻が読めない", { ...down(), probe: BROKEN }, "10分ほど空けてやり直してください"],
    ["REST の上限", down(BROKEN, fail("HTTP 403: API rate limit exceeded", `HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: ${RESET}\r\n\r\n{}`)), `${clock}に解けるので`],
    ["認証", down(AUTH, AUTH), "回数制限ではない失敗です"],
    ["通信", down(NETWORK, NETWORK), "回数制限ではない失敗です"],
    ["読めない形", down(ok("<html>"), ok("HTTP/2.0 200 OK\r\n\r\n{}")), "回数制限ではない失敗です"],
    ["REST の 404", down(BROKEN, NOT_FOUND), "回数制限ではない失敗です"],
  ] as const)("両方失敗して記録が無ければ止める: %s", async (_, github, phrase) => {
    const s = scene(github);
    const reason = await s.push();
    expect(reason).toContain("push を止めました");
    expect(reason).toContain(phrase);
    expect(reason).not.toContain("GitHub にありません");
    expect(reason).not.toContain("形を直");
    expect(s.calls.filter((call) => call === "probe").length).toBeLessThanOrEqual(4);
  });

  test("上限でない失敗では、上限の時刻を調べない", async () => {
    const s = scene(down(AUTH, AUTH));
    await s.push();
    expect(s.calls).not.toContain("probe");
  });

  test("両方失敗しても、記録があれば public の条件を満たす push は通し、上限の時刻は調べない", async () => {
    const s = await remembered();
    s.set(down());
    expect(await s.push()).toBeUndefined();
    expect(s.calls).toEqual(["graphql alice/closed", "rest alice/closed"]);
  });

  test.each([
    ["ほかのコマンドとつないだ", {}, CHAINED, "単独のコマンド"],
    ["noreply でない名義", { emails: "me@example.com" }, undefined, "コミットの名義"],
    ["鍵のファイル", { files: ".env" }, undefined, "鍵か環境変数のファイル"],
    ["private のアドレス", { text: "a@private.example" }, undefined, "privatePatterns"],
    ["持ち主の別の repo の番号", { text: "alice/secret#1 を直す" }, undefined, "alice/secret の公開範囲などを調べられない"],
    ["push 先の番号", { text: "alice/closed#1 を直す" }, undefined, "alice/closed の公開範囲などを調べられない"],
    ["既定のブランチ", {}, "git -C /w/x push origin main", "既定のブランチです"],
  ] as const)("両方失敗して記録がある（前は private）とき止める: %s", async (_, more, command, phrase) => {
    const s = await remembered();
    s.set({ ...down(), ...more });
    expect(await s.push(command)).toContain(phrase);
  });

  test.each([
    "git -C /w/x push origin",
    "git -C /w/x push --all origin",
    "git -C /w/x push --mirror origin",
    "git -C /w/x push --tags origin fix",
    "git -C /w/x push --follow-tags origin fix",
  ])("両方失敗したら、送る中身を確かめきれない形は止める: %s", async (command) => {
    const s = await remembered();
    s.set({ ...down(), emails: "me@example.com" });
    expect(await s.push(command)).toContain("git push -u origin <ブランチ> の形");
  });

  test("両方失敗しても、-u を付けたブランチの push は条件を満たせば通す", async () => {
    const s = await remembered();
    s.set(down());
    expect(await s.push("git -C /w/x push -u origin fix")).toBeUndefined();
  });

  test.each([
    ["fork", { fork: true }, "fork"],
    ["移った repo", { name: "alice/renamed" }, "移っています"],
    ["main でない既定のブランチ", { branch: "fix" }, "既定のブランチです"],
  ] as const)("記録の値で止める: %s", async (_, first, phrase) => {
    const s = await remembered(first);
    s.set(down());
    expect(await s.push()).toContain(phrase);
  });

  test("REST の調べ直しで成功した値も記録する", async () => {
    const s = scene({ graphql: () => BROKEN });
    await s.push();
    s.set(down());
    expect(await s.push()).toBeUndefined();
  });

  test("無いと分かった repo の記録は捨てる", async () => {
    const s = await remembered();
    s.set({ graphql: () => UNRESOLVED });
    expect(await s.push()).toContain("GitHub にありません");
    expect(s.calls).toEqual(["graphql alice/closed"]);
    s.set(down());
    expect(await s.push()).toContain("push を止めました");
  });

  test("持ち主でない repo は、記録も調べもなしに止める", async () => {
    const s = scene({ url: "https://github.com/someone/lib.git" });
    expect(await s.push()).toContain("alice のリポジトリではありません");
    expect(s.calls).toEqual([]);
  });

  const open = (repo: string) => graphqlOf(repo, { visibility: "PUBLIC" });
  test("漏れ検査の参照先は、REST の調べ直しで確かめる", async () => {
    const graphql = (repo: string) => (repo === "alice/closed" ? open(repo) : LIMIT);
    const s = scene({ graphql, rest: (repo) => restOf(repo, { visibility: "PUBLIC" }), text: "alice/other#1" });
    expect(await s.push()).toBeUndefined();
    s.set({ graphql, rest: (repo) => restOf(repo), text: "alice/other#1" });
    expect(await s.push()).toContain("private の alice/other の番号があります");
    s.set({ graphql, rest: () => BROKEN, text: "alice/other#1" });
    expect(await s.push()).toContain(`${clock}に解けるので`);
  });

  test("1回の判定では、同じ repo を1回だけ調べる", async () => {
    const s = scene({ graphql: (repo) => (repo === "alice/closed" ? open(repo) : graphqlOf(repo, { visibility: "PUBLIC" })), text: "alice/closed#1 alice/other#2" });
    expect(await s.push("git -C /w/x push origin fix more")).toBeUndefined();
    expect(s.calls).toEqual(["graphql alice/closed", "graphql alice/other"]);
    s.set({});
    expect(await s.push("git -C /w/x push origin fix && git -C /w/x push origin more")).toBeUndefined();
    expect(s.calls).toEqual(["graphql alice/closed"]);
  });
});

describe("実装の役でない bot の push", () => {
  test("private は通し、GraphQL だけの失敗は REST で調べ直す", async () => {
    const s = scene();
    expect(await s.otherPush()).toBeUndefined();
    s.set({ graphql: () => LIMIT });
    expect(await s.otherPush()).toBeUndefined();
    expect(s.calls).toEqual(["graphql alice/closed", "rest alice/closed"]);
  });

  test("REST で public なら止める", async () => {
    const s = scene({ graphql: () => BROKEN, rest: (repo) => restOf(repo, { visibility: "PUBLIC" }) });
    expect(await s.otherPush()).toContain("PUBLIC");
  });

  test.each([
    ["上限", down(), `${clock}に解けるので`],
    ["認証", down(AUTH, AUTH), "回数制限ではない失敗です"],
    ["通信", down(NETWORK, NETWORK), "回数制限ではない失敗です"],
    ["REST の 404", down(BROKEN, NOT_FOUND), "回数制限ではない失敗です"],
  ] as const)("両方失敗したら、記録があっても止める: %s", async (_, github, phrase) => {
    const s = await remembered();
    s.set(github);
    const reason = await s.otherPush();
    expect(reason).toContain("public とみなして止めます");
    expect(reason).toContain(phrase);
  });

  test("両方失敗して記録が無くても止める", async () => {
    expect(await scene(down()).otherPush()).toContain("public とみなして止めます");
  });

  test("無い repo は、前と同じく通す", async () => {
    const s = scene({ graphql: () => UNRESOLVED });
    expect(await s.otherPush()).toBeUndefined();
    expect(s.calls).toEqual(["graphql alice/closed"]);
  });
});

describe("push の外は、REST も記録も使わない", () => {
  const merge = `gh pr merge 3 -R alice/closed --squash --match-head-commit ${HEAD} --author-email ${NOREPLY}`;
  const post = "gh pr create -R alice/closed --head fix --title t --body b";
  const create = `gh repo create alice/new --private --source ${SPACE}/work/implementer/a/new --push`;
  const claim = `bun ${tracker.script} claim alice/closed#1`;

  test.each([
    ["マージ", (s: ReturnType<typeof scene>) => s.authority("dev-manager", merge), "確認できませんでした"],
    ["PR の作成", (s: ReturnType<typeof scene>) => s.authority("implementer", post), "確認できませんでした"],
    ["repo の作成", (s: ReturnType<typeof scene>) => s.authority("implementer", create), "確認できませんでした"],
    ["担当", (s: ReturnType<typeof scene>) => s.tracker(claim), "確認できませんでした"],
  ])("両方失敗する間は、記録があっても止める: %s", async (_, act, phrase) => {
    const s = await remembered();
    s.approvals.record(`判定: 合格 alice/closed#3 ${HEAD}`);
    s.set(down());
    expect(await act(s)).toContain(phrase);
    expect(s.calls.filter((call) => call.startsWith("rest"))).toEqual([]);
  });
});
