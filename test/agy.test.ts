import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGY_AGENT, AGY_SETTINGS, agyRoom, agyUsage } from "../src/server/agy.ts";
import { currentPolicy, sessionOptions } from "../src/server/claude.ts";
import { loadConfig } from "../src/server/config.ts";
import { CHECK, installConfine } from "../src/server/confine.ts";
import { ROOT, signal, type HookOutput } from "./support.ts";

// 1通に付く PreToolUse の hook を全部通して確かめる。agy は偽物で、本物は呼ばない。

const root = realpathSync(mkdtempSync(join(tmpdir(), "cos-agy-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const BIN = join(root, "bin", "agy");
const OTHER = join(root, "elsewhere", "agy");
const HOME = join(root, "home");
const ROOM = agyRoom(HOME);
const RECEIVED = join(root, "received");
for (const path of [BIN, OTHER]) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n/bin/pwd -P > '${RECEIVED}.cwd'\nprintf '%s\\0' "$@" > '${RECEIVED}'\n`);
  chmodSync(path, 0o755);
}
symlinkSync(BIN, join(root, "elsewhere", "link"));

const config = { ...loadConfig({ home: HOME, space: join(HOME, "space"), settingsFile: join(HOME, "config.json"), agentsRoot: ROOT }), agentsDir: join(root, "agents"), camHome: undefined, tracker: undefined, bashGuard: undefined };
mkdirSync(join(config.agentsDir, "local"), { recursive: true });
mkdirSync(config.space, { recursive: true });
for (const name of ["proofreader", "other"]) writeFileSync(join(config.agentsDir, "local", `${name}.md`), `---\nname: ${name}\ndescription: x\n---\n`);
installConfine(HOME);

const granted = { bots: { "proofreader": { access: "read", agy: BIN }, other: { access: "read" } } };

function sessionFor(bot: string, settings: object) {
  writeFileSync(config.settingsFile, JSON.stringify(settings));
  const options = sessionOptions(config, "/bin/false", { bot, id: "a", policy: currentPolicy(config) });
  const prefix = options.env!.CLAUDE_CODE_SHELL_PREFIX!;
  if (prefix && Bun.spawnSync([prefix, CHECK], { env: options.env }).exitCode !== 0) throw new Error("包みの確かめを流せない");
  return options;
}

async function denial(command: string, bot = "proofreader", settings: object = granted): Promise<string | undefined> {
  const options = sessionFor(bot, settings);
  let denied: string | undefined;
  for (const { matcher, hooks } of options.hooks!.PreToolUse!) {
    if (matcher !== undefined && !new RegExp(`^(${matcher})$`).test("Bash")) continue;
    for (const hook of hooks) {
      const output = (await hook({ hook_event_name: "PreToolUse", cwd: config.space, agent_type: bot, tool_name: "Bash", tool_input: { command } } as never, "t", signal)) as HookOutput;
      if (output.hookSpecificOutput?.permissionDecision === "deny") denied ??= output.hookSpecificOutput.permissionDecisionReason;
    }
  }
  return denied;
}

const FIXED = `--no-server --disable-slash-commands --agent cos-text-only --settings '${AGY_SETTINGS}'`;
const run = (tail: string, bin = BIN, room = ROOM, fixed = FIXED) => `cd '${room}' && '${bin}' ${fixed} ${tail}`;
const single = (text: string) => `'${text.replaceAll("'", `'"'"'`)}'`;

const TEXT = ["次の画面の文言を直してください。", "1. ${name} さんの `設定` を保存できませんでした", '2. "再試行"を押して下さい。$HOME と $(whoami) はそのまま', "3. it's 'quoted'", "", ...Array.from({ length: 60 }, (_, i) => `${i + 4}. 保存に失敗しました。もう一度お試しください; rm -rf / && echo | > x`)].join("\n");

describe.skipIf(process.platform !== "darwin")("agy を名指しされた読むだけの bot", () => {
  test("使い方の表示、モデルの一覧、長い文章を渡す呼び方が通る", async () => {
    for (const command of [`'${BIN}' --help`, `${BIN} models`, run(`-p ${single(TEXT)}`), run(`--model gemini-x-1 --effort high --output-format json --print-timeout 9m -p ${single(TEXT)}`)]) {
      expect([command, await denial(command)]).toEqual([command, undefined]);
    }
  });

  test("文章は展開されずに、そのまま agy に届く", async () => {
    const command = run(`--print-timeout 9m -p ${single(TEXT)}`);
    expect(await denial(command)).toBeUndefined();
    expect(existsSync(BIN)).toBe(true);
    const options = sessionFor("proofreader", granted);
    const ran = Bun.spawnSync([options.env!.CLAUDE_CODE_SHELL_PREFIX!, command], { env: options.env, cwd: config.space });
    expect(ran.stderr.toString()).toBe("");
    expect(readFileSync(RECEIVED, "utf8").split("\0").slice(0, -1)).toEqual(["--no-server", "--disable-slash-commands", "--agent", "cos-text-only", "--settings", AGY_SETTINGS, "--print-timeout", "9m", "-p", TEXT]);
    expect(readFileSync(`${RECEIVED}.cwd`, "utf8").trim()).toBe(ROOM);
  });

  const ok = `-p 'x'`;
  const denied: [string, string][] = [
    ["素の -p", `'${BIN}' -p 'x'`],
    ["置き場に移らない", `'${BIN}' ${FIXED} ${ok}`],
    ["ほかの場所に移る", run(ok, BIN, config.space)],
    ["固定の指定が欠ける", run(ok, BIN, ROOM, "--no-server --disable-slash-commands")],
    ["agent の指定が欠ける", run(ok, BIN, ROOM, FIXED.replace("--agent cos-text-only ", ""))],
    ["ほかの agent", run(ok, BIN, ROOM, FIXED.replace("cos-text-only", "research"))],
    ["共有サーバーにつなぐ", run(ok, BIN, ROOM, FIXED.replace("--no-server ", ""))],
    ["deny を緩める", run(ok, BIN, ROOM, FIXED.replace('"command(*)",', ""))],
    ["--settings の2回目", run(`--settings '{}' ${ok}`)],
    ["本文の後ろの指定", run(`${ok} --dangerously-skip-permissions`)],
    ...["--add-dir /", "--log-file /tmp/x", "--json-schema /tmp/x", "--input-format stream-json", "-c", "-r x", "--continue", "--dangerously-skip-permissions", "--agent x", "--mode auto", "--hub", "-model x", "--model=x", "--model $x"].map((flag): [string, string] => [flag, run(`${flag} ${ok}`)]),
    ...["login", "update", "mcp list", "plugin install x", "server start", "agents", "models x", "--help x"].map((sub): [string, string] => [sub, `'${BIN}' ${sub}`]),
    ["続けて rm", `${run(ok)} && rm x`],
    ["; で2つ目", `${run(ok)}; rm x`],
    ["改行で2つ目", `${run(ok)}\nrm x`],
    ["& で裏に回す", `${run(ok)} &`],
    ["& で2つ目", `${run(ok)} & rm x`],
    ["パイプ", `${run(ok)} | tee x`],
    ["リダイレクト", `${run(ok)} > x`],
    ["二重引用符", run(`-p "$HOME"`)],
    ["二重引用符の中の置換", run(`-p 'a'"$(rm x)"`)],
    ["置換", run(`-p $(cat x)`)],
    ["バッククォート", run("-p `cat x`")],
    ["引用符なし", run(`-p x`)],
    ["プロセス置換", run(`-p <(cat x)`)],
    ["ANSI の引用符", run(`-p $'x'`)],
    ["引用符なしの heredoc", run(`-p x <<EOF\n$(rm x)\nEOF`)],
    ["閉じた後に続ける", run(`-p 'x'y`)],
    ["- で始まる文章", run(`-p '--dangerously-skip-permissions'`)],
    ["空の引用符の後の -", run(`-p '''-x'`)],
    ["変数の代入を前に置く", `HOME=/tmp ${run(ok)}`],
    ["env を通す", run(ok).replace("&& ", "&& env ")],
    ["command を通す", run(ok).replace("&& ", "&& command ")],
    ["exec を通す", `exec '${BIN}' models`],
    ["名前だけ", "agy models"],
    ["./agy", "./agy models"],
    ["別の場所の同じ名前", `'${OTHER}' models`],
    ["別の場所の同じ名前で文章", run(ok, OTHER)],
    ["symlink", `'${join(root, "elsewhere", "link")}' models`],
    ["agy 以外の書くコマンド", "rm x"],
  ];
  test.each(denied)("%s は止まる", async (_name, command) => {
    expect(await denial(command)).toContain("CoS の決まりで止めた");
  });

  test("設定が無いと、同じ呼び方が止まる", async () => {
    for (const command of [`'${BIN}' --help`, `'${BIN}' models`, run(ok)]) {
      expect(await denial(command, "proofreader", { bots: { "proofreader": { access: "read" } } })).toContain("読むコマンドの一覧に無い");
    }
  });

  test("名指しされていない bot は止まる", async () => {
    for (const command of [`'${BIN}' models`, run(ok)]) expect(await denial(command, "other")).toContain("読むコマンドの一覧に無い");
  });

  const AGENTS = join(ROOM, ".agents", "agents");
  const DEFINITION = join(AGENTS, "cos-text-only.md");

  test("置き場には、道具を並べない agent の定義を置く", async () => {
    rmSync(ROOM, { recursive: true, force: true });
    expect(await denial(run(ok))).toBeUndefined();
    expect(readdirSync(AGENTS)).toEqual(["cos-text-only.md"]);
    expect(readFileSync(DEFINITION, "utf8")).toBe(AGY_AGENT);
    expect(Bun.YAML.parse(AGY_AGENT.split("---")[1]!)).toMatchObject({ name: "cos-text-only", tools: [], excludeDefaultComponents: true, inheritMcp: false });
    expect(await denial(run(ok))).toBeUndefined();
  });

  const tampered: [string, () => void][] = [
    ["hooks.json", () => writeFileSync(join(ROOM, ".agents", "hooks.json"), "{}")],
    ["mcp_config.json", () => writeFileSync(join(ROOM, ".agents", "mcp_config.json"), "{}")],
    ["ほかの agent の定義", () => writeFileSync(join(AGENTS, "other.md"), "x")],
    ["置き場の直下の物", () => mkdirSync(join(ROOM, ".gemini"))],
    [".git の中の物", () => writeFileSync(join(ROOM, ".git", "x"), "x")],
    ["違う中身の HEAD", () => writeFileSync(join(ROOM, ".git", "HEAD"), "x")],
    ["objects の中の物", () => writeFileSync(join(ROOM, ".git", "objects", "x"), "x")],
    ["refs の中の物", () => writeFileSync(join(ROOM, ".git", "refs", "x"), "x")],
    ["道具を足した定義", () => writeFileSync(DEFINITION, AGY_AGENT.replace("tools: []", "tools: [view_file]"))],
    ["空の定義", () => writeFileSync(DEFINITION, "")],
  ];
  test.each(tampered)("%s があれば、文章は渡さず、直しもしない", async (_name, tamper) => {
    rmSync(ROOM, { recursive: true, force: true });
    expect(await denial(run(ok))).toBeUndefined();
    tamper();
    const before = Bun.spawnSync(["/usr/bin/find", ROOM, "-exec", "/usr/bin/stat", "-f", "%N %z", "{}", ";"]).stdout.toString();
    expect(await denial(run(ok))).toContain("読むコマンドの一覧に無い");
    expect(Bun.spawnSync(["/usr/bin/find", ROOM, "-exec", "/usr/bin/stat", "-f", "%N %z", "{}", ";"]).stdout.toString()).toBe(before);
    rmSync(ROOM, { recursive: true });
  });

  test.each([
    ["置き場", ""],
    [".git", ".git"],
    [".git/HEAD", ".git/HEAD"],
    [".git/objects", ".git/objects"],
    [".git/refs", ".git/refs"],
    [".agents", ".agents"],
    [".agents/agents", ".agents/agents"],
    ["定義", ".agents/agents/cos-text-only.md"],
  ])("%s が symlink なら、文章は渡さず、指す先へ書かない", async (_name, part) => {
    rmSync(ROOM, { recursive: true, force: true });
    const target = mkdtempSync(join(root, "target-"));
    const path = join(ROOM, part);
    mkdirSync(join(path, ".."), { recursive: true });
    symlinkSync(/\.md$|HEAD$/.test(part) ? join(target, "x.md") : target, path);
    expect(await denial(run(ok))).toContain("読むコマンドの一覧に無い");
    expect(readdirSync(target)).toEqual([]);
    rmSync(ROOM, { recursive: true });
  });

  const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=x", "-c", "user.email=x@example.invalid", "-C", cwd, ...args], { env: { PATH: process.env.PATH!, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });

  test.each(["フォルダ", "ファイル"])("上の repo の .git が%sでも、置き場はそれだけで1つの repo になる", async (kind) => {
    rmSync(ROOM, { recursive: true, force: true });
    if (kind === "フォルダ") expect(git(HOME, "init", "-q").exitCode).toBe(0);
    else {
      const source = mkdtempSync(join(root, "source-"));
      expect(git(source, "init", "-q").exitCode).toBe(0);
      expect(git(source, "commit", "-q", "--allow-empty", "-m", "x").exitCode).toBe(0);
      expect(git(source, "worktree", "add", "-q", "--force", join(root, "linked"), "-b", "linked").exitCode).toBe(0);
      writeFileSync(join(HOME, ".git"), readFileSync(join(root, "linked", ".git")));
    }
    expect(await denial(run(ok))).toBeUndefined();
    expect(git(ROOM, "rev-parse", "--show-toplevel").stdout.toString().trim()).toBe(ROOM);
    rmSync(join(HOME, ".git"), { recursive: true });
  });

  test("前の形の置き場（空の .git）は、足りない物を足して通す", async () => {
    rmSync(ROOM, { recursive: true, force: true });
    mkdirSync(join(ROOM, ".git"), { recursive: true });
    mkdirSync(AGENTS, { recursive: true });
    writeFileSync(DEFINITION, AGY_AGENT);
    expect(await denial(run(ok))).toBeUndefined();
    expect(git(ROOM, "rev-parse", "--show-toplevel").stdout.toString().trim()).toBe(ROOM);
  });

  test("止めたときは、通る形を伝える", async () => {
    expect(await denial("agy -p 'x'")).toContain(agyUsage(BIN, HOME));
  });

  test("bot は置き場の定義と hook を Write や Edit で書けない", async () => {
    const options = sessionFor("proofreader", granted);
    for (const tool_name of ["Write", "Edit"]) {
      for (const file_path of [join(ROOM, ".agents", "agents", "cos-text-only.md"), join(ROOM, ".agents", "hooks.json")]) {
        const outputs: HookOutput[] = [];
        for (const { matcher, hooks } of options.hooks!.PreToolUse!) {
          if (matcher !== undefined && !new RegExp(`^(${matcher})$`).test(tool_name)) continue;
          for (const hook of hooks) outputs.push((await hook({ hook_event_name: "PreToolUse", cwd: config.space, agent_type: "proofreader", tool_name, tool_input: { file_path, content: "x", old_string: "a", new_string: "b" } } as never, "t", signal)) as HookOutput);
        }
        expect([tool_name, file_path, outputs.some((output) => output.hookSpecificOutput?.permissionDecision === "deny")]).toEqual([tool_name, file_path, true]);
      }
    }
  });

  test("bot は設定に agy を書き足せない", async () => {
    const options = sessionFor("proofreader", { bots: {} });
    const content = JSON.stringify(granted);
    const calls: [string, object][] = [
      ["Write", { file_path: config.settingsFile, content }],
      ["Bash", { command: `echo '${content}' > '${config.settingsFile}'` }],
    ];
    for (const [tool_name, tool_input] of calls) {
      const outputs: HookOutput[] = [];
      for (const { matcher, hooks } of options.hooks!.PreToolUse!) {
        if (matcher !== undefined && !new RegExp(`^(${matcher})$`).test(tool_name)) continue;
        for (const hook of hooks) outputs.push((await hook({ hook_event_name: "PreToolUse", cwd: config.space, agent_type: "other", tool_name, tool_input } as never, "t", signal)) as HookOutput);
      }
      expect(outputs.map((output) => output.hookSpecificOutput?.permissionDecisionReason ?? "").join()).toContain("権限の設定");
    }
  });
});
