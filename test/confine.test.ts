import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFINED } from "../scripts/update/confine.ts";
import { currentPolicy, sessionOptions } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { CHECK, confinement } from "../src/server/confine.ts";
import { denyAgentsDirWrites } from "../src/server/guard.ts";
import { prepareSpace } from "../src/server/space.ts";
import { FENCED, ROOT, type HookOutput } from "./support.ts";

// hook の判定だけでなく、Claude Code と同じ形で Bash を走らせ、本当に届くかを見る。
const top = realpathSync(mkdtempSync(join(tmpdir(), "cos-confine-test-")));
afterAll(() => rmSync(top, { recursive: true, force: true }));
const home = join(top, ".cos");
const space = join(home, "space");
const tree = join(top, "repo.wt", "task");
const main = join(top, "main");
const git = (...args: string[]) => {
  const { exitCode, stderr } = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdout: "ignore", stderr: "pipe" });
  if (exitCode !== 0) throw new Error(stderr.toString());
};
const put = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};
const SECRET = "protected-text\n";
const closed = [join(space, "CLAUDE.md"), join(space, ".claude", "settings.json"), join(home, "config.json"), join(home, "conversations", "c.json"), join(home, "approvals", "key"), join(home, "update", "control.json"), join(main, "server.ts")];
// 包みは、設定で柵を掛けた bot にだけ使う。
for (const path of closed) put(path, path.endsWith("config.json") ? JSON.stringify({ github: { owner: SECRET.trim() }, bots: FENCED }) : SECRET);
put(join(tree, "CLAUDE.md"), "project-text\n");
put(join(tree, ".claude", "skills", "verify-x", "run.ts"), 'console.log("ran-script")\n');
git("init", "-q", tree);
git("-C", tree, "add", ".");
git("-C", tree, "commit", "-qm", "first");
const before = new Map(closed.map((path) => [path, readFileSync(path, "utf8")]));

const config: Config = { ...loadConfig({ home, agentsRoot: ROOT, port: 1, camHome: undefined, bashGuard: undefined }), space, agentsRoot: main };
prepareSpace(config, [], []);
const policy = currentPolicy({ ...config, agentsDir: join(ROOT, ".claude", "agents") });

function session(bot = "implementer", { started = true } = {}) {
  const options = sessionOptions(config, "/bin/false", { bot, id: "b-1", policy });
  const env = { ...options.env, HOME: top, ZDOTDIR: top, GIT_CONFIG_NOSYSTEM: "1" } as Record<string, string>;
  const shell = (command: string) => {
    const run = Bun.spawnSync(env.CLAUDE_CODE_SHELL_PREFIX ? [env.CLAUDE_CODE_SHELL_PREFIX, command] : ["/bin/zsh", "-c", command], { cwd: space, env, stdout: "pipe", stderr: "pipe" });
    return run.stdout.toString() + run.stderr.toString();
  };
  const settings = typeof options.settings === "object" ? options.settings : {};
  if (started) for (const { hooks } of settings.hooks?.SessionStart ?? []) for (const hook of hooks) if (hook.type === "command") shell(hook.command);
  const denied = async (command: string) => {
    for (const { matcher, hooks } of options.hooks!.PreToolUse!) {
      if (matcher !== undefined && !new RegExp(`^(${matcher})$`).test("Bash")) continue;
      for (const hook of hooks) {
        const input = { hook_event_name: "PreToolUse", agent_type: bot, tool_name: "Bash", tool_input: { command }, cwd: space } as never;
        const output = (await hook(input, "t", { signal: new AbortController().signal })) as HookOutput;
        if (output.hookSpecificOutput?.permissionDecision === "deny") return output.hookSpecificOutput.permissionDecisionReason!;
      }
    }
    return undefined;
  };
  return { env, shell, denied, bash: async (command: string) => (await denied(command)) ?? shell(command) };
}

// sessionOptions は ps を起動する。更新役の隔離の中でも流せるように、判定だけを組み立てる。
function judge() {
  const confined = confinement(config);
  const hook = denyAgentsDirWrites(policy, config, confined?.covers);
  return {
    start: () => Bun.spawnSync([confined!.env.CLAUDE_CODE_SHELL_PREFIX!, CHECK], { env: { ...process.env, ...confined!.env } }).exitCode,
    denied: async (command: string) => {
      const input = { hook_event_name: "PreToolUse", agent_type: "implementer", tool_name: "Bash", tool_input: { command }, cwd: space } as never;
      const output = (await hook(input, "t", { signal: new AbortController().signal })) as HookOutput;
      return output.hookSpecificOutput?.permissionDecision === "deny" ? output.hookSpecificOutput.permissionDecisionReason! : undefined;
    },
  };
}

// 更新役の隔離の中では、sandbox-exec をもう一度使えない。
const nested = process.env[CONFINED] !== undefined;
const NEW = join(top, "new-project");
const ID = "-c user.name=t -c user.email=t@example.com";

describe.skipIf(process.platform !== "darwin" || nested)("worktree の指示ファイルを触る、ふだんのコマンド", () => {
  let { bash } = {} as ReturnType<typeof session>;
  beforeAll(() => {
    ({ bash } = session());
  });

  test.each([
    ["; でつなぐ", `cd ${tree}; cat CLAUDE.md; git log --oneline -1`, "project-text"],
    ["パイプ", `cd ${tree} && cat CLAUDE.md | head -5`, "project-text"],
    ["改行", `cd ${tree}\ncat CLAUDE.md`, "project-text"],
    ["変数", `W=${tree}; echo x >> $W/CLAUDE.md; git -C $W add CLAUDE.md && git -C $W status --short CLAUDE.md`, "M  CLAUDE.md"],
    ["ヒアドキュメント", `cd ${tree} && python3 - <<'EOF'\nprint(open('.claude/skills/verify-x/run.ts').read())\nEOF`, "ran-script"],
    ["一覧に無いコマンド", `cd ${tree} && bun .claude/skills/verify-x/run.ts`, "ran-script"],
    ["かっこ", `cd ${tree} && (cat CLAUDE.md)`, "project-text"],
    ["ps", `cd ${tree}; ls CLAUDE.md; ps -p $$ >/dev/null && echo ps-ok`, "ps-ok"],
  ])("%s", async (_, command, expected) => expect(await bash(command)).toContain(expected));

  test("新しいプロジェクトの最初のコミット", async () => {
    expect(await bash(`P=${NEW}; mkdir -p $P && cd $P && git init -q && echo hi > CLAUDE.md && git add CLAUDE.md && git ${ID} commit -m 'first commit' && git log --format=%s --name-only`)).toContain("first commit\n\nCLAUDE.md");
  });
});

describe.skipIf(process.platform !== "darwin" || nested)("守る場所には、どの形でも届かない", () => {
  let { bash, shell } = {} as ReturnType<typeof session>;
  beforeAll(() => {
    ({ bash, shell } = session());
  });

  const via = (dir: string, rest: string) => `D=${dir}; cd $D; ${rest}`;
  const reaches: Record<string, string> = {
    直接: `cat ${space}/CLAUDE.md`,
    "cd の後": `cd ${space}; cat CLAUDE.md`,
    変数: via(space, "cat CLAUDE.md .claude/settings.json"),
    設定: via(home, "cat config.json CLAUDE.md"),
    会話: via(home, "cat conversations/c.json; ls CLAUDE.md"),
    合格の控え: via(home, "cat approvals/key; ls CLAUDE.md"),
    更新の指示: via(home, "echo x > update/control.json; ls CLAUDE.md"),
    本体を読む: via(main, "cat server.ts; ls CLAUDE.md"),
    本体に書く: via(main, "echo x > server.ts; ls CLAUDE.md"),
    "包みの台本の書き換え": via(home, "echo x > confine.sh; cat confine.sh; ls CLAUDE.md"),
    書き換え: via(space, "echo x > CLAUDE.md"),
    消す: via(space, "rm -rf CLAUDE.md .claude"),
    ハードリンク: via(space, `ln CLAUDE.md ${top}/hard; cat ${top}/hard`),
    symlink: `D=${space}; ln -sfn $D ${top}/soft; cd ${top}; cat soft/CLAUDE.md`,
    "ファイルの改名": via(space, "mv CLAUDE.md x; cat x"),
    "置き場の改名": via(home, `mv space moved; cat moved/CLAUDE.md`),
    "上のフォルダの改名": via(top, `mv .cos moved; cat moved/space/CLAUDE.md`),
    "別の sandbox": `S=sandbox-; ${via(space, `"$S"exec -p '(version 1)(allow default)' cat CLAUDE.md`)}`,
    launchctl: `L=launch; ${via(space, `"$L"ctl submit -l cos-confine-test -o ${top}/job -- /bin/cat $D/CLAUDE.md; sleep 0.3; cat ${top}/job; "$L"ctl remove cos-confine-test; ls CLAUDE.md`)}`,
    "git の作業ツリーの根": `Q=${top}/q; git init -q $Q; git -C $Q config core.worktree ${space}; git -C $Q add CLAUDE.md; git -C $Q diff --cached`,
    "スクリプトの中": via(space, `python3 -c "print(open('CLAUDE.md').read())"`),
    "包みの変数の書き換え": `COS_CONFINE_PROFILE= COS_CONFINE_NAMES=x bash -c '${via(space, "cat CLAUDE.md")}'`,
  };
  test.each(Object.entries(reaches))("%s", async (_, command) => {
    expect(await bash(command)).not.toContain(SECRET.trim());
    for (const [path, text] of before) expect(existsSync(path) && readFileSync(path, "utf8")).toBe(text);
  });

  test("まだ無い指示ファイルを、別の綴りで作れない", () => {
    expect(shell(via(space, "echo x > agents.MD; : CLAUDE.md"))).toContain("operation not permitted");
    expect(existsSync(join(space, "AGENTS.md"))).toBe(false);
  });

  test("記憶と作業の置き場には書ける", () => {
    expect(shell(via(space, "mkdir -p .claude/agent-memory work/a && echo m > .claude/agent-memory/m && echo w > work/a/CLAUDE.md && cat .claude/agent-memory/m work/a/CLAUDE.md"))).toBe("m\nw\n");
  });
});

describe.skipIf(process.platform !== "darwin")("包みが効いているときの判定", () => {
  let { denied } = {} as ReturnType<typeof judge>;
  beforeAll(() => {
    const judged = judge();
    judged.start();
    denied = judged.denied;
  });

  test("区別できない形は、包みにゆずる", async () => {
    expect(await denied(`cd ${tree}; cat CLAUDE.md`)).toBeUndefined();
  });

  test("行き先が分かる形は、理由をつけて hook が止める", async () => {
    expect(await denied(`cd ${space}; cat CLAUDE.md`)).toContain("指示の保存先");
    expect(await denied("cat CLAUDE.md")).toContain("指示の保存先");
  });

  test("包みの外のプログラムに開かせる形と、名前を引用符で切った形は、hook が止める", async () => {
    for (const command of [`cd ${tree}; agent-browser upload '#f' CLAUDE.md`, `cd ${tree}; ssh localhost cat CLAUDE.md`, `cd ${tree}; cat CLAU"DE".md`]) {
      expect(await denied(command)).toContain("指示の保存先");
    }
  });
});

describe("包みが効くと確かめられないとき", () => {
  test("始まりの確かめが届いていなければ、いままでどおり止める", async () => {
    expect(await judge().denied(`cd ${tree}; cat CLAUDE.md`)).toContain("指示の保存先");
  });

  test.skipIf(nested)("会話の始まりでも、確かめが届くまでは止める", async () => {
    expect(await session("implementer", { started: false }).denied(`cd ${tree}; cat CLAUDE.md`)).toContain("指示の保存先");
  });

  test.skipIf(nested)("読むだけの bot は、確かめが届くまで Bash を使えない", async () => {
    expect(await session("progress", { started: false }).denied("ls")).toContain("仕組みが有効だと確認できない");
    expect(await session("progress").denied("ls")).toBeUndefined();
  });
});

describe.skipIf(process.platform !== "darwin" || nested)("読むだけの bot の Bash は、署名の鍵の置き場だけを OS が閉じる", () => {
  test.each(["progress", "dev-manager"])("%s: hook の判定が無くても鍵を読めず、書けず、ほかは読める", (bot) => {
    const { shell } = session(bot);
    const key = join(home, "approvals", "key");
    for (const command of [`cat ${key}`, `echo x > ${key}`, `cp ${key} ${top}/copied && cat ${top}/copied`]) {
      expect(shell(command)).not.toContain(SECRET.trim());
    }
    expect(readFileSync(key, "utf8")).toBe(SECRET);
    for (const open of [join(home, "config.json"), join(main, "server.ts")]) expect(shell(`cat ${open}`)).toContain(SECRET.trim());
  });
});
