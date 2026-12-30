import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Approvals, approvalsDir, denyApprovalsAccess } from "../src/server/approvals.ts";
import { guardAuthority } from "../src/server/authority.ts";
import type { World } from "../src/server/world.ts";
import { github, NOREPLY, policy } from "./support.ts";

const HEAD = "a".repeat(40);
const MOVED = "b".repeat(40);
const passed = (number = 3, head = HEAD) => `判定: 合格 alice/closed#${number} ${head}`;
const newDir = () => join(mkdtempSync(join(tmpdir(), "cos-approvals-")), "approvals");
const dbOf = (dir: string) => join(dir, "heads.sqlite");
const keyOf = (dir: string) => join(dir, "key");
const headAfterRestart = (dir: string, number = 3) => new Approvals(dir).head("alice/closed", number);

function approvedDir(): string {
  const dir = newDir();
  new Approvals(dir).record(passed());
  return dir;
}

function rewrite(dir: string, sql: string, ...values: string[]): void {
  const db = new Database(dbOf(dir));
  db.run(sql, values);
  db.close();
}

describe("サーバーの立て直し", () => {
  test("合格は、立て直した後も残る", () => {
    const dir = newDir();
    new Approvals(dir).record(passed());
    expect(new Approvals(dir).head("alice/closed", 3)).toBe(HEAD);
  });

  for (const [label, report] of [
    ["不合格", `判定: 不合格 alice/closed#3 ${HEAD}`],
    ["判定できない", `判定: 判定できない alice/closed#3 ${HEAD}`],
    ["どの PR か読めない報告", "判定: 不合格。alice/closed#3 は落ちた"],
  ] as const) {
    test(`${label}で取り消した合格は、立て直した後も戻らない`, () => {
      const dir = approvedDir();
      new Approvals(dir).record(passed(4));
      new Approvals(dir).record(report);
      expect(headAfterRestart(dir)).toBeUndefined();
      expect(headAfterRestart(dir, 4)).toBe(HEAD);
    });
  }

  test("立て直した後のマージは、head の一致と CI の条件を通らないと止まる", async () => {
    const dir = approvedDir();
    const world = (head: string, state: "passed" | "failed") =>
      ({
        github,
        repo: async () => ({ nameWithOwner: "alice/closed", visibility: "PRIVATE", isFork: false, defaultBranch: "main" }),
        pr: async () => ({ state: "OPEN", isDraft: false, author: "alice", crossRepository: false, base: "main", head, checks: [{ name: "test", state }], closes: [] }),
      }) as unknown as World;
    const merge = async (setup: World, head = HEAD) => {
      const command = `gh pr merge 3 -R alice/closed --squash --match-head-commit ${head} --author-email ${NOREPLY}`;
      const input = { hook_event_name: "PreToolUse", cwd: "/tmp", agent_type: "dev-manager", tool_name: "Bash", tool_input: { command } } as never;
      return JSON.stringify(await guardAuthority(policy, "/tmp/space", new Approvals(dir), setup)(input, "t", { signal: new AbortController().signal }));
    };
    expect(await merge(world(HEAD, "passed"))).toBe("{}");
    expect(await merge(world(MOVED, "passed"))).toContain("合格の後に head が");
    expect(await merge(world(MOVED, "passed"), MOVED)).toContain("合格にした head は");
    expect(await merge(world(HEAD, "failed"))).toContain("CI が通っていません");
  });
});

describe("信用できない控え", () => {
  const forged = JSON.stringify([["alice/closed#3", HEAD], ["alice/closed#9", MOVED]]);
  const attacks: [string, (dir: string) => void][] = [
    ["合格を書き足した", (dir) => rewrite(dir, "UPDATE sealed SET body = ?", forged)],
    ["署名を消した", (dir) => rewrite(dir, "UPDATE sealed SET body = ?, mac = ''", forged)],
    ["ほかの置き場の控えを写した", (dir) => copyFileSync(dbOf(approvedDir()), dbOf(dir))],
    ["鍵が無い", (dir) => rmSync(keyOf(dir))],
    ["鍵の形が違う", (dir) => writeFileSync(keyOf(dir), "x")],
    ["控えが SQLite でない", (dir) => writeFileSync(dbOf(dir), "x".repeat(5000))],
    ["控えが途中で切れている", (dir) => writeFileSync(dbOf(dir), readFileSync(dbOf(dir)).subarray(0, 5000))],
    ["控えが空", (dir) => writeFileSync(dbOf(dir), "")],
    ["控えを読めない", (dir) => chmodSync(dbOf(dir), 0)],
  ];
  for (const [label, attack] of attacks) {
    test(`${label}: どの合格も使わず、次の合格から控え直す`, () => {
      const dir = approvedDir();
      attack(dir);
      const approvals = new Approvals(dir);
      expect(approvals.head("alice/closed", 3)).toBeUndefined();
      expect(approvals.head("alice/closed", 9)).toBeUndefined();
      approvals.record(passed(5));
      expect(headAfterRestart(dir, 5)).toBe(HEAD);
      expect(headAfterRestart(dir, 3)).toBeUndefined();
      expect(headAfterRestart(dir, 9)).toBeUndefined();
    });
  }

  test("動いている間の書き足しも使わない", () => {
    const dir = newDir();
    const approvals = new Approvals(dir);
    approvals.record(passed());
    rewrite(dir, "UPDATE sealed SET body = ?", forged);
    expect(approvals.head("alice/closed", 9)).toBeUndefined();
  });
});

describe("書き込み", () => {
  test("控えに書けず消せもしないときは、取り消しを優先し、立て直した後も戻らない", () => {
    const dir = approvedDir();
    const flag = (value: string) => expect(Bun.spawnSync(["chflags", value, dbOf(dir)]).exitCode).toBe(0);
    flag("uchg");
    try {
      const approvals = new Approvals(dir);
      expect(approvals.head("alice/closed", 3)).toBe(HEAD);
      approvals.record(`判定: 不合格 alice/closed#3 ${HEAD}`);
      expect(approvals.head("alice/closed", 3)).toBeUndefined();
      expect(approvals.problem).toContain("合格の記録");
      expect(headAfterRestart(dir)).toBeUndefined();
    } finally {
      flag("nouchg");
    }
    expect(headAfterRestart(dir)).toBeUndefined();
  });

  test("置き場を作れないときは、例外を出さずに合格を控えない", () => {
    const root = mkdtempSync(join(tmpdir(), "cos-approvals-"));
    writeFileSync(join(root, "file"), "");
    const approvals = new Approvals(join(root, "file", "approvals"));
    approvals.record(passed());
    expect(approvals.head("alice/closed", 3)).toBeUndefined();
    expect(approvals.problem).toBeDefined();
  });

  test("同じ置き場に別のプロセスが同時に書いても、どの合格も消えない", async () => {
    const dir = newDir();
    const code = `
      import { Approvals } from ${JSON.stringify(join(import.meta.dir, "../src/server/approvals.ts"))};
      const approvals = new Approvals(${JSON.stringify(dir)});
      const from = Number(process.argv.at(-1));
      for (let i = 0; i < 20; i++) approvals.record(\`判定: 合格 alice/closed#\${from + i} ${HEAD}\`);
    `;
    const writers = [100, 200, 300, 400].map((from) => Bun.spawn([process.execPath, "-e", code, String(from)], { stderr: "pipe" }));
    expect(await Promise.all(writers.map((writer) => writer.exited))).toEqual([0, 0, 0, 0]);
    const missing = [100, 200, 300, 400].flatMap((from) => Array.from({ length: 20 }, (_, i) => from + i)).filter((number) => headAfterRestart(dir, number) !== HEAD);
    expect(missing).toEqual([]);
  });

  test("書いている途中で落ちたら、書く前の控えが残る", async () => {
    const dir = approvedDir();
    const code = `
      import { SealedHeads } from ${JSON.stringify(join(import.meta.dir, "../src/server/approvals.ts"))};
      new SealedHeads(${JSON.stringify(dir)}).update((heads) => { heads.clear(); process.kill(process.pid, "SIGKILL"); });
    `;
    expect(await Bun.spawn([process.execPath, "-e", code]).exited).not.toBe(0);
    expect(headAfterRestart(dir)).toBe(HEAD);
  });

  test("200件を超えたら、古い控えから捨てる", () => {
    const dir = newDir();
    const approvals = new Approvals(dir);
    for (let number = 1; number <= 200; number++) approvals.record(passed(number));
    approvals.record(passed(1));
    approvals.record(passed(201));
    expect(headAfterRestart(dir, 1)).toBe(HEAD);
    expect(headAfterRestart(dir, 2)).toBeUndefined();
    expect(headAfterRestart(dir, 201)).toBe(HEAD);
  });

  test("COS_HOME ごとに分かれ、ほかのユーザーからは読めない", () => {
    const dir = approvedDir();
    expect(headAfterRestart(newDir())).toBeUndefined();
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(keyOf(dir)).mode & 0o777).toBe(0o600);
  });

  test("控えを見ただけでは、置き場を作らない", () => {
    const dir = newDir();
    expect(headAfterRestart(dir)).toBeUndefined();
    expect(existsSync(dir)).toBe(false);
  });
});

describe("bot からの読み書き", () => {
  const home = join(mkdtempSync(join(tmpdir(), "cos-home-")), "home");
  const dir = approvalsDir(home);
  const space = join(home, "space");
  mkdirSync(dir, { recursive: true });
  mkdirSync(space);
  const denied = async (tool_name: string, tool_input: object, root = home) => {
    const input = { hook_event_name: "PreToolUse", cwd: space, agent_type: "implementer", tool_name, tool_input } as never;
    return JSON.stringify(await denyApprovalsAccess(root)(input, "t", { signal: new AbortController().signal })).includes('"deny"');
  };

  for (const [tool, input] of [
    ["Read", { file_path: join(dir, "key") }],
    ["Write", { file_path: join(dir, "heads.sqlite") }],
    ["Edit", { file_path: "../approvals/key" }],
    ["Grep", { pattern: ".", path: dir }],
    ["Glob", { pattern: "*", path: dir }],
    ["Bash", { command: `cat ${dir}/key` }],
    ["Bash", { command: "cat ../approvals/key" }],
    ["Bash", { command: "sqlite3 '../approvals/heads.sqlite' 'select 1'" }],
    ["Bash", { command: "echo x >../approvals/key" }],
    ["Bash", { command: "cd .. && cat approvals/key" }],
    ["Bash", { command: "cat ../approvals/$F" }],
    ["Bash", { command: "cat ../approvals/`echo key`" }],
    ["Bash", { command: `cat ${space}/../approvals/$F` }],
    ["Bash", { command: `cd ${dir} && cat key` }],
  ] as const) {
    test(`止める: ${tool} ${JSON.stringify(input).replaceAll(home, "<home>")}`, async () => expect(await denied(tool, input)).toBe(true));
  }
  test("~ と $HOME で書いた形も止める", async () => {
    for (const prefix of ["~", "$HOME", "${HOME}"]) expect(await denied("Bash", { command: `cat ${prefix}/.cos-none/approvals/key` }, join(homedir(), ".cos-none"))).toBe(true);
  });
  test("名前が似ているだけの場所と、文の中の語は止めない", async () => {
    for (const command of ["cat /tmp/cos.wt/approvals-persist/README.md", "gh pr comment 3 --body 'approvals/key の話'", `ls ${dir}-old`, "bun test test/approvals.test.ts"]) {
      expect(await denied("Bash", { command })).toBe(false);
    }
    expect(await denied("Read", { file_path: join(space, "approvals", "x") })).toBe(false);
  });
  test("読むだけに狭めた bot は、置き場を含むフォルダの中身を検索できない", async () => {
    const search = async (path: string, fromAbove: boolean) => {
      const input = { hook_event_name: "PreToolUse", cwd: space, tool_name: "Grep", tool_input: { pattern: ".", path } } as never;
      return JSON.stringify(await denyApprovalsAccess(home, { fromAbove })(input, "t", { signal: new AbortController().signal })).includes('"deny"');
    };
    for (const path of [dirname(home), "/"]) expect([await search(path, true), await search(path, false)]).toEqual([true, false]);
    expect(await search(space, true)).toBe(false);
  });
});
